import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
import {parseArgs} from 'node:util';
import {tmpdir} from 'node:os';
import {createApp} from '../server/app.mjs';
import {exportClassroomPptx} from '../server/classroom-export.mjs';
import {classroomSummary,readClassroomArchive} from '../server/classroom-artifact.mjs';
const root=process.cwd();
const {values:{source}}=parseArgs({options:{source:{type:'string'}}});
if(!source)throw Error('请提供含已发布 ODE 归档的只读 --source。');
const dataDir=await fs.mkdtemp(path.join(tmpdir(),'mentory-pptx-stage-'));
try{
  for(const name of ['state.json','courses','AGENTS.md'])
    await fs.cp(path.join(source,name),path.join(dataDir,name),{recursive:true,mode:2});
  const state=JSON.parse(await fs.readFile(dataDir+'/state.json'));
  const room=Object.values(state.videoClassrooms.rooms).find(item=>item.artifact?.formatVersion===4);
  assert.ok(room,'源工作区需要一份独立 v2 视频归档。');
  const sourceState=await fs.readFile(path.join(source,'state.json'));
  const out=await fs.mkdtemp(root+'/test-results/classroom-pptx-stage-');
  const pptx=out+'/original-archive.pptx';
  await fs.writeFile(pptx,await exportClassroomPptx(dataDir,room,classroomSummary(room,room.artifact)));
  const app=await createApp({port:0,dataDir,keyFile:'',baseUrl:'http://127.0.0.1:1',mock:false,
    classroomProvider:()=>assert.fail('PPTX import does not generate a classroom'),activationToken:undefined});
  const origin=await app.listen();
  process.env.PLAYWRIGHT_BROWSERS_PATH=root+'/.tools/browsers';
  const {chromium}=createRequire(root+'/package.json')('./.tools/node_modules/playwright');
  const browser=await chromium.launch();
  try{
    const page=await browser.newPage({viewport:{width:1440,height:900}});
    page.on('pageerror',e=>console.log('PAGE',e.message));
    page.on('response',r=>{if(r.status()>=400)console.log('HTTP',r.status(),r.url());});
    await page.goto(origin+'/#video/'+encodeURIComponent(room.courseId)+'/'+room.id);
    const frame=page.frameLocator('#video-classroom iframe');
    await frame.getByRole('switch').click();
    await frame.getByRole('button',{name:'课件素材'}).click();
    const picker=frame.getByRole('dialog',{name:'课件素材'});
    await picker.locator('input[type=file]').setInputFiles(pptx);
    await picker.getByRole('button',{name:'替换当前画布'}).waitFor({timeout:22000});
    const pages=await picker.locator('option').count();
    assert.equal(pages,room.artifact.slideCount??8);
    await page.screenshot({path:out+'/import-1440.png'});
    await picker.getByRole('button',{name:'替换当前画布'}).click();
    const saving=page.waitForResponse(r=>r.url().endsWith('/edit'),{timeout:22000});
    await frame.getByRole('button',{name:'保存新版本'}).click();
    const response=await saving;
    const result=await response.json();
    assert.ok(response.ok(),JSON.stringify(result));
    assert.equal(result.classroom.version,room.artifact.version+1);
    const current=result.classroom;
    const archive=async summary=>{
      const owner=app.store.videoClassrooms.getOwner(room.courseId,room.id);
      return readClassroomArchive(dataDir,owner,new URL(summary.artifactUrl,origin).searchParams,room.id);
    };
    const original=await archive(classroomSummary(room,room.artifact));
    const published=await archive(current);
    assert.equal(published.manifest.formatVersion,4);
    assert.deepEqual(published.manifest.audio,original.manifest.audio);
    assert.deepEqual(published.files,original.files);
    const validDraft=response.request().postDataJSON().nativeDraft;
    const importedCanvas=validDraft.scenes[0].content.canvas;
    const savedCanvas=published.manifest.scenes[0].content.canvas;
    assert.ok(savedCanvas.theme.fontName.trim());
    assert.ok(importedCanvas.elements.some(element=>element.type==='text' &&
      savedCanvas.elements.some(saved=>saved.id===element.id && saved.defaultFontName===element.defaultFontName)));
    await page.reload();
    const reloaded=page.locator('#video-classroom iframe[data-engine=openmaic-stage][data-ready=true]');
    await reloaded.waitFor();
    assert.ok((await reloaded.getAttribute('data-artifact')).includes(current.artifactId));
    await frame.getByTestId('scene-item').first().waitFor();

    const invalidDraft=structuredClone(validDraft);
    for(const scene of invalidDraft.scenes){
      // v2 widgets were converted while publishing the new native archive.
      scene.content=structuredClone(published.manifest.scenes.find(saved=>saved.id===scene.id).content);
    }
    invalidDraft.scenes[0].content.canvas.theme.fontName='invalid; background: url(https://example.invalid)';
    const rejected=await page.evaluate(async ({endpoint,input})=>{
      const health=await fetch('/api/health');
      const response=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json',
        'X-Mentory-Workspace':health.headers.get('X-Mentory-Workspace')},body:JSON.stringify(input)});
      return {status:response.status,result:await response.json()};
    },{endpoint:response.url(),input:{nativeDraft:invalidDraft,expectedVersion:current.version,
      expectedArtifactId:current.artifactId,operationId:randomUUID()}});
    assert.equal(rejected.status,422);
    assert.equal(rejected.result.code,'CLASSROOM_EDIT_INVALID');
    assert.equal(rejected.result.error,'课堂字体无效。');
    assert.deepEqual(classroomSummary(app.store.videoClassrooms.getOwner(room.courseId,room.id)),current);
    assert.deepEqual((await archive(current)).bytes,published.bytes);
    await fs.writeFile(out+'/evidence.json',JSON.stringify({ok:true,pages,base:room.artifact.artifactId,
      updatedVersion:current.version,updatedArtifact:current.artifactId,reload:true,invalidFontStatus:rejected.status},null,2));
    assert.deepEqual(await fs.readFile(path.join(source,'state.json')),sourceState);
    console.log('PPTX native imported and saved',out);
  }finally{await browser.close();await app.close();}
}finally{await fs.rm(dataDir,{recursive:true,force:true});}
