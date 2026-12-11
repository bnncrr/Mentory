import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import {createApp} from '../server/app.mjs';
import {prepareClassroomArtifact} from '../server/classroom-artifact.mjs';
import {seedVideo} from './fixtures/classroom-portable.mjs';
import {nativeFixture} from './fixtures/classroom-native.mjs';
import {classroomStreamReply,streamClassroomReply} from './fixtures/classroom-model-stream.mjs';

const proof=path.resolve(process.env.MENTORY_TEST_PROOF||'test-results/agy-fix-2026-12-01');
await fs.mkdir(proof,{recursive:true});
const output=await fs.mkdtemp(path.join(proof,'batch3-discussion-'));
process.env.PLAYWRIGHT_BROWSERS_PATH=path.resolve('.tools/browsers');
const playwright=createRequire(import.meta.url)('../.tools/node_modules/playwright');
let directed=false,frames=0;
const model=http.createServer(async(req,res)=>{
  const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
  assert.equal(req.url,'/v1/chat/completions');
  assert.equal(req.headers.authorization,undefined);
  assert.equal(body.stream,true);
  const tool=!directed&&body.tools?.some(item=>item.function?.name==='call_agent');
  if(tool)directed=true;
  frames++;
  streamClassroomReply(res,'openai-completions',body.model,tool);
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
    directed=false;frames=0;
    const browser=await playwright[engine].launch();
    try{
      const room=randomUUID(),scope={courseId:course.id,classroomId:room,strict:true};
      const fixture=await nativeFixture(scope);
      try{
        await seedVideo(app.store,course,await prepareClassroomArtifact(fixture.artifactFile,scope),{id:room});
      }finally{await fixture.cleanup();}
      const page=await browser.newPage({viewport:{width:1440,height:900}});
      await page.route(/^https?:/,route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
      await page.goto(base+'/#video/'+course.id+'/'+room);
      const stage=page.frameLocator('iframe[data-engine=openmaic-stage][data-ready=true]');
      await stage.getByRole('button',{name:'播放',exact:true}).click();
      const preview=stage.locator('[data-recorded-preview=true]').first();
      await preview.waitFor();
      await stage.getByRole('button',{name:'中途插话',exact:true}).click();
      const box=stage.getByRole('textbox',{name:'课堂提问'});
      await box.fill('这一步应该比较什么？');
      const response=page.waitForResponse(r=>r.url().endsWith('/stage/discussion'));
      await box.press('Enter');
      const stream=await response;
      assert.equal(stream.status(),200);
      await stage.locator('.mentory-chat-drawer').getByText(classroomStreamReply,{exact:true}).first().waitFor();
      assert.ok(directed&&frames>=2);
      assert.equal(await preview.isVisible(),false);
      assert.equal(await stage.locator('#mentory-narration').evaluate(audio=>audio.paused),true);
      await page.screenshot({path:path.join(output,engine+'-1440-插话教学回复.png'),animations:'disabled'});
      console.log(engine,stream.status(),frames,output);
    }finally{await browser.close();}
  }
}finally{
  await app?.close();
  await new Promise(resolve=>model.close(resolve));
}
