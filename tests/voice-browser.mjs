// Set MINDALONG_VOICE_TEST_WAV to exercise a prepared local model with a public or synthetic clip.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {createApp} from '../server/app.mjs';

process.env.PLAYWRIGHT_BROWSERS_PATH=path.resolve('.tools/browsers');
const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const wav=process.env.MINDALONG_VOICE_TEST_WAV;
const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'mindalong-dictation-test-'));
const app=await createApp({mock:true,port:0,dataDir,keyFile:path.join(dataDir,'unused'),...(!wav?{speechDir:path.join(dataDir,'weights')}:{})});
let browser;
try{
  const url=await app.listen();
  browser=await chromium.launch({args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream',...(wav?['--use-file-for-fake-audio-capture='+path.resolve(wav)]:[])]});
  const page=await browser.newPage({permissions:['microphone'],viewport:{width:390,height:844}});
  await page.addInitScript(()=>{
    const get=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    window.tracksForTest=[];
    navigator.mediaDevices.getUserMedia=async spec=>{
      const stream=await get(spec);window.tracksForTest.push(...stream.getTracks());return stream;
    };
  });
  const errors=[],requests=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>{if(r.resourceType()!=='data')requests.push(r.url());});
  await page.goto(url);await page.waitForSelector('[data-teacher="advisor"]',{state:'attached'});
  const bar=page.locator('#message-input');
  await bar.fill('保留这段课堂草稿');
  if(!wav){
    await page.getByRole('button',{name:'语音输入',exact:true}).click();
    await page.getByRole('button',{name:'语音设置'}).click();
  }else{
    await page.locator('#menu-toggle').click();await page.locator('#settings-button').click();
    await page.getByRole('button',{name:'语音输入',exact:true}).last().click();
  }
  const settings=page.locator('.voice-settings');
  await settings.getByRole('radio',{name:/INT8/}).waitFor();
  await settings.getByRole('radio',{name:/FP32/}).check();
  await page.waitForFunction(()=>document.querySelector('[data-model-prepare]')?.textContent==='下载并准备'&&document.querySelector('[name=speech-model][value=sensevoice-fp32]').checked);
  await settings.getByLabel('模型下载源').selectOption('https://hf-mirror.com');
  await settings.getByLabel('识别语言').selectOption('zh');
  await page.waitForFunction(()=>document.querySelector('[name=language]').value==='zh'&&!document.querySelector('[name=language]').disabled);
  if(await page.locator('header [data-section]').isVisible())await page.locator('header [data-section]').click();
  await page.locator('nav [data-section=connection]').click();
  if(await page.locator('header [data-section]').isVisible())await page.locator('header [data-section]').click();
  await page.locator('[data-section=speech]').click();
  await page.waitForFunction(()=>document.querySelector('[name=speech-model][value=sensevoice-fp32]')?.checked);
  assert.equal(await settings.getByLabel('模型下载源').inputValue(),'https://hf-mirror.com');
  assert.equal(await settings.getByLabel('识别语言').inputValue(),'zh');
  await page.setViewportSize({width:320,height:725});
  assert.ok(await settings.evaluate(el=>el.getBoundingClientRect().right<=innerWidth&&el.scrollWidth<=el.clientWidth+1));
  const evidence=path.resolve('test-results','local-voice-settings');
  await fs.mkdir(evidence,{recursive:true});await page.screenshot({path:path.join(evidence,'mobile.png'),animations:'disabled'});
  await page.setViewportSize({width:390,height:844});
  await settings.getByRole('radio',{name:/INT8/}).check();
  await page.waitForFunction(()=>document.querySelector('[name=speech-model][value=sensevoice-local]').checked&&!document.querySelector('[name=language]').disabled);
  if(wav){
    const tryVoice=settings.locator('[data-try-voice]');await tryVoice.click();
    await settings.locator('[data-voice-action]',{hasText:'完成录音'}).waitFor();
    await page.waitForTimeout(6500);await tryVoice.click();await settings.locator('output:not([hidden])').waitFor({timeout:60000});
    const result=await settings.locator('output').innerText();assert.ok(result.trim());console.log('✔ 设置内试录：'+result);
  }
  await page.locator('#settings-page [data-return]').first().click();
  assert.equal(await bar.inputValue(),'保留这段课堂草稿');
  assert.equal(app.store.getTeacherView('advisor').messages.some(m=>m.role==='user'),false);
  if(!wav){
    await page.route('**/api/speech/status',r=>r.fulfill({json:{phase:'standby'}}));
    await page.route('**/api/speech/transcribe',async r=>{
      const data=r.request().postDataBuffer();
      assert.equal(data.toString('ascii',0,4),'RIFF');assert.equal(data.readUInt32LE(24),16000);assert.equal(data.readUInt16LE(22),1);
      await r.fulfill({json:{text:'你好，老师。'}});
    });
  }
  const editor=page.locator('#message-input'),button=page.locator('#voice-button');
  await editor.fill('原有草稿。');
  await button.click();await page.waitForSelector('#voice-button.recording');
  await editor.fill('录音时继续输入。');
  await page.waitForTimeout(wav?6800:900);
  const transcribed=page.waitForResponse(r=>r.url()===url+'/api/speech/transcribe');
  await button.click();const response=await transcribed;
  const result=await response.json();assert.equal(response.status(),200);
  assert.ok(result.text);await page.waitForFunction(text=>document.querySelector('#message-input').value.endsWith(text),result.text);
  assert.equal(await editor.inputValue(),'录音时继续输入。'+result.text);
  assert.equal(requests.filter(r=>r.endsWith('/api/messages')).length,0);
  assert.ok(requests.every(r=>r.startsWith(url+'/')||r.startsWith('data:')));
  await button.click();await page.waitForSelector('#voice-button.recording');await page.locator('#voice-panel [data-voice-dismiss]').click();
  assert.equal(await editor.inputValue(),'录音时继续输入。'+result.text);
  const released=()=>page.waitForFunction(()=>window.tracksForTest.length>0 && window.tracksForTest.every(t=>t.readyState==='ended'));
  await released();
  await button.click();await page.waitForSelector('#voice-button.recording');
  await page.locator('#menu-toggle').click();await page.locator('#files-nav').click();await released();
  await page.locator('#menu-toggle').click();await page.locator('[data-teacher="advisor"]').click();
  assert.equal(await editor.inputValue(),'录音时继续输入。'+result.text);
  assert.equal(await page.locator('#voice-panel').isVisible(),false);
  await button.click();await page.waitForSelector('#voice-button.recording');
  const micRect=await button.boundingBox(), sendRect=await page.locator('#send-button').boundingBox();
  assert.ok(micRect.x+micRect.width<sendRect.x && sendRect.x+sendRect.width<=390);
  await page.locator('#voice-panel [data-voice-dismiss]').click();await released();
  if(!wav){
    await page.evaluate(()=>{navigator.mediaDevices.getUserMedia=async()=>{throw new DOMException('test denied','NotAllowedError');};});
    await button.click();
    await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('麦克风权限未开启'));
    assert.equal(await page.locator('#voice-panel').isVisible(),false);await released();
  }
  await editor.fill('校对后的提问');const sent=page.waitForResponse(r=>r.url()===url+'/api/messages');await page.locator('#send-button').click();await sent;
  assert.equal(app.store.getTeacherView('advisor').messages.filter(m=>m.role==='user').at(-1).text,'校对后的提问');
  assert.deepEqual(errors,[]);console.log('✔ 录音、16 kHz WAV、本机转写、保留编辑、取消和手动发送；转写结果：'+result.text);
}finally{await browser?.close();await app.close();await fs.rm(dataDir,{recursive:true,force:true});}
