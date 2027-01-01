import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import {createApp} from '../server/app.mjs';
import {prepareClassroomArtifact} from '../server/classroom-artifact.mjs';
import {seedVideo} from './fixtures/classroom-portable.mjs';
import {nativeFixture,syntheticWave} from './fixtures/classroom-native.mjs';
import {classroomStreamReply,streamClassroomReply} from './fixtures/classroom-model-stream.mjs';

const proof=path.resolve(process.env.MENTORY_TEST_PROOF||'test-results/agy-fix-2026-12-01');
await fs.mkdir(proof,{recursive:true});
const output=await fs.mkdtemp(path.join(proof,'batch3-discussion-'));
process.env.PLAYWRIGHT_BROWSERS_PATH=path.resolve('.tools/browsers');
const playwright=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const secondReply='第二次还要检查观察时间。';
let directed=false,frames=0,reply;
const model=http.createServer(async(req,res)=>{
  const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
  assert.equal(req.url,'/v1/chat/completions');
  assert.equal(req.headers.authorization,undefined);
  assert.equal(body.stream,true);
  const tool=!directed&&body.tools?.some(item=>item.function?.name==='call_agent');
  if(tool)directed=true;
  frames++;
  streamClassroomReply(res,'openai-completions',body.model,tool,{text:reply});
});
await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));
let app;
try{
  app=await createApp({port:0,previousPort:0,dataDir:path.join(output,'data'),mock:false,keyFile:''});
  const base=await app.listen(), workspace=app.store.getState().workspace.id;
  const selected=await fetch(base+'/api/settings',{method:'POST',headers:{'Content-Type':'application/json','X-Mentory-Workspace':workspace},
    body:JSON.stringify({id:'new',protocol:'openai-completions',baseUrl:'http://127.0.0.1:'+model.address().port+'/v1',model:'fixture-tutor'})});
  assert.ok(selected.ok,await selected.text());
  const {course}=await app.store.createCourse({name:'课中插话验收'});
  for(const engine of ['chromium','firefox']){
    directed=false;frames=0;reply=classroomStreamReply;
    const browser=await playwright[engine].launch();
    try{
      const room=randomUUID(),scope={courseId:course.id,classroomId:room,strict:true};
      const fixture=await nativeFixture(scope);
      try{
        const sample=syntheticWave();
        const long=Buffer.concat([sample,...Array(4).fill(sample.subarray(44))]);
        long.writeUInt32LE(long.length-8,4);
        long.writeUInt32LE(long.length-44,40);
        await fs.writeFile(path.join(fixture.directory,'audio/slide.wav'),long);
        await seedVideo(app.store,course,await prepareClassroomArtifact(fixture.artifactFile,scope),{id:room});
      }finally{await fixture.cleanup();}
      const page=await browser.newPage({viewport:{width:1440,height:900}});
      await page.route(/^https?:/,route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
      await page.goto(base+'/#video/'+course.id+'/'+room);
      const stage=page.frameLocator('iframe[data-engine=openmaic-stage][data-ready=true]');
      await stage.getByRole('button',{name:'播放',exact:true}).click();
      const preview=stage.locator('[data-recorded-preview=true]').first();
      await preview.waitFor();
      const frame=await (await page.locator('iframe[data-engine=openmaic-stage]').elementHandle()).contentFrame();
      await frame.waitForFunction(()=>document.getElementById('mentory-narration')?.currentTime>=8);
      await stage.getByRole('button',{name:'中途插话',exact:true}).click();
      const box=stage.getByRole('textbox',{name:'课堂提问'});
      await box.fill('这一步应该比较什么？');
      const paused=await stage.locator('#mentory-narration').evaluate(audio=>{
        window.resumed=[];
        document.addEventListener('playing',({target})=>{
          if(target.id==='mentory-narration')window.resumed.push({src:target.currentSrc,time:target.currentTime});
        },true);
        return {src:audio.currentSrc,time:audio.currentTime,paused:audio.paused};
      });
      assert.ok(paused.paused && paused.time>=8);
      const response=page.waitForResponse(r=>r.url().endsWith('/stage/discussion'));
      await box.press('Enter');
      const stream=await response;
      assert.equal(stream.status(),200);
      await stage.locator('.mentory-chat-drawer').getByText(classroomStreamReply,{exact:true}).first().waitFor();
      assert.ok(directed&&frames>=2);
      assert.equal(await preview.isVisible(),false);
      assert.equal(await stage.locator('#mentory-narration').evaluate(audio=>audio.paused),true);
      await page.screenshot({path:path.join(output,engine+'-1440-插话教学回复.png'),animations:'disabled'});
      directed=false;reply=secondReply;
      await page.keyboard.press('t');
      await box.fill('那第二次观察呢？');
      const next=page.waitForResponse(r=>r.url().endsWith('/stage/discussion'));
      await box.press('Enter');
      assert.equal((await next).status(),200);
      await stage.locator('.mentory-chat-drawer').getByText(secondReply,{exact:true}).first().waitFor();
      assert.deepEqual(await frame.evaluate(()=>window.resumed),[]);
      const notice=stage.locator('.mentory-return-point');
      const marker=stage.locator('[data-mentory-return]');
      assert.equal(await notice.count(),0);
      assert.equal(await marker.count(),0);
      await stage.getByRole('button',{name:'结束讨论',exact:true}).first().click();
      await frame.waitForFunction(()=>window.resumed.length || [...document.querySelectorAll('button')]
        .some(b=>b.getBoundingClientRect().width && (b.getAttribute('aria-label')||b.title||b.innerText)==='播放'));
      if(!await frame.evaluate(()=>window.resumed.length))
        await stage.getByRole('button',{name:'播放',exact:true}).click();
      await frame.waitForFunction(()=>window.resumed.length);
      const [resumed]=await frame.evaluate(()=>window.resumed);
      assert.equal(resumed.src,paused.src);
      assert.ok(Math.abs(resumed.time-paused.time)<.25,`paused at ${paused.time}, resumed at ${resumed.time}`);
      await notice.waitFor({timeout:1500});
      assert.equal(await notice.innerText(),'继续第 1 页讲解 · 第 1 段');
      assert.ok(await marker.evaluate(el=>{
        const rect=el.getBoundingClientRect();
        return el.closest('#screen-element-code')!==null && rect.width>0 && rect.width<innerWidth/2 &&
          rect.height>0 && getComputedStyle(el).outlineStyle==='solid';
      }));
      await page.screenshot({path:path.join(output,engine+'-续播.png'),animations:'disabled'});
      await page.waitForFunction(time=>document.querySelector('iframe[data-engine=openmaic-stage]')._lastPlayback?.time>time+.25,paused.time);
      // An explicit seek on the very same clip wins over the old discussion stop.
      await stage.getByRole('slider',{name:'课堂播放进度'}).press('Home');
      await frame.waitForFunction(()=>window.mentoryStage.timelineTime()===0);
      await frame.evaluate(()=>{window.resumed=[];});
      await stage.getByRole('button',{name:'播放',exact:true}).click();
      await frame.waitForFunction(()=>window.resumed.length);
      const [replay]=await frame.evaluate(()=>window.resumed);
      assert.equal(replay.src,paused.src);
      assert.ok(replay.time<.25);
      assert.equal(await notice.count(),0);
      assert.equal(await marker.count(),0);
      console.log(engine,stream.status(),frames,{paused:paused.time,resumed:resumed.time,replay:replay.time},output);
    }finally{await browser.close();}
  }
}finally{
  await app?.close();
  await new Promise(resolve=>model.close(resolve));
}
