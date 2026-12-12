import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {chmod,mkdir,mkdtemp,readFile,unlink,writeFile} from 'node:fs/promises';
import http from 'node:http';
import {createRequire} from 'node:module';
import path from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {createApp} from '../server/app.mjs';
import {archiveCollection} from '../server/source-collections.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

process.env.PLAYWRIGHT_BROWSERS_PATH ||= path.resolve('.tools/browsers');
const require=createRequire(import.meta.url);
const {chromium}=require('../.tools/node_modules/playwright');
const sharp=require('../.runtime/node_modules/sharp');
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const picture=color=>sharp({create:{width:320,height:240,channels:3,background:color}}).png().toBuffer();
const [attachmentImage,referenceImage,replacement,overwritten]=await Promise.all(
  ['#c53070','#3659a8','#efda45','#49e4a1'].map(picture)
);
const root=await mkdtemp(path.resolve('test-results/continuation-evidence-'));
const importRoot=path.join(root,'synthetic-imports');
await mkdir(importRoot);

async function endpoint(defaultResponse) {
  const calls=[],steps=[];
  const server=http.createServer(async(req,res)=>{
    const pathname=new URL(req.url,'http://127.0.0.1').pathname;
    if(req.method!=='POST'||!pathname.endsWith('/messages'))return res.writeHead(404).end();
    const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    calls.push(body);
    const step=steps.shift()??defaultResponse;
    if(step===401){
      res.writeHead(401,{'content-type':'application/json'});
      return res.end(JSON.stringify({error:{type:'authentication_error',message:'合成 401'}}));
    }
    respond(res,step);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  assert.notEqual(server.address().port,3210);
  return {calls,steps,url:'http://127.0.0.1:'+server.address().port,close:async()=>{
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  }};
}

const [a,b]=await Promise.all([endpoint(401),endpoint({text:'合成独立续答完成'})]);
const app=await createApp({port:0,previousPort:0,dataDir:path.join(root,'data'),keyFile:'',lessonReview:false});
const base=await app.listen();
assert.notEqual(new URL(base).port,'3210');
const api=async(route,data)=>{
  const options=data===undefined?undefined:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)};
  const response=await fetch(base+route,options);
  const body=await response.json();
  assert.ok(response.ok,JSON.stringify(body));
  return body;
};
const waitRun=async id=>{
  for(let i=0;i<600;i++){
    const run=app.store.getRun(id);
    if(['error','complete','interrupted','cancelled'].includes(run?.status))return run;
    await wait(25);
  }
  assert.fail('等待运行超时 '+id);
};
const imageHashes=body=>body.messages.flatMap(message=>message.content)
  .filter(part=>part?.type==='image').map(part=>sha256(Buffer.from(part.source.data,'base64'))).sort();
const summary={node:process.version,stages:[]};
async function record(label,info) {
  summary.stages.push({label,...info});
  console.log(label,JSON.stringify(info));
  await writeFile(path.join(root,'summary.json'),JSON.stringify(summary,null,2)+'\n');
}

let browser,page;
const retryRoute=fixture=>'/api/runs/'+fixture.run.id+'/retry';
const article=fixture=>page.locator('[data-message-id="'+fixture.original.id+'"]');
const dialog=()=>page.getByRole('dialog',{name:'独立续答原问题'});
const confirmButton=()=>dialog().getByRole('button',{name:'确认并独立续答'});
const postResponse=route=>page.waitForResponse(res=>res.url()===base+route&&res.request().method()==='POST');
const checkpoint=name=>page.screenshot({path:path.join(root,name+'.png'),animations:'disabled'});
const problemText=state=>'只续答这条原题 ORIGINAL-'+state;
const boardText=state=>'发送时冻结的标注 FROZEN-BOARD-'+state;
const referenceComment='只看原图的蓝色框选内容 FROZEN-REFERENCE-COMMENT';
const attachmentName='原附件.png';
const referenceName='课堂引用图.png';
const evidenceIssue=/原|提交时/;
const unavailable=/缺失|已修改|已变更|不可|无法|核对|校验/;

async function inClass(fixture) {
  await page.goto(base+'/#chat/'+encodeURIComponent(fixture.teacher.id));
  await page.locator('#header-title .classroom-course').getByText(fixture.course.name,{exact:true}).waitFor();
  await page.locator('#message-input:enabled').waitFor();
}

async function readReference(id,crop) {
  await page.locator('#open-reader').click();
  await page.getByRole('searchbox',{name:'搜索本课资料'}).fill(referenceName);
  await page.locator('[data-reader-open="'+id+'"]').first().click();
  const image=page.locator('.reader-region-surface img');
  await image.evaluate(img=>img.decode());
  if(crop){
    await page.getByRole('button',{name:'框选区域',exact:true}).click();
    const box=await image.boundingBox();
    await page.mouse.move(box.x+box.width*.18,box.y+box.height*.15);
    await page.mouse.down();
    await page.mouse.move(box.x+box.width*.62,box.y+box.height*.54,{steps:6});
    await page.mouse.up();
    await page.locator('[data-reader-drawer]').click();
    await page.getByRole('button',{name:'引用框选区域',exact:true}).waitFor();
    await page.locator('[data-reader-note]').fill(referenceComment);
  }else await page.locator('[data-reader-drawer]').click();
  await page.locator('[data-reader-add]').click();
  await page.locator('#attachment-tray [data-draft-ref]').waitFor();
}

async function originalTurn(id,{reference,crop=false,fromDirectory=false}={}) {
  const {course,teacher}=await api('/api/courses',{name:'原件复验 '+id});
  const board=app.store.getBoard(teacher.id);
  board.pages[0].notes.push({id:'original-note',x:50,y:75,text:boardText(id),color:'#434f9a'});
  await api('/api/boards/'+teacher.id,{board,expectedVersion:board.version});
  let source,material;
  if(reference){
    if(fromDirectory){
      const directory=path.join(importRoot,id);
      await mkdir(directory);
      source={directory,courseId:course.id,filename:path.join(directory,referenceName)};
      await writeFile(source.filename,referenceImage);
      source.imported=await archiveCollection(app.store,{directory,courseId:course.id});
      material=app.store.getCourse(course.id).materials.find(file=>file.name===referenceName);
    }else{
      material=await api('/api/upload',{teacherId:teacher.id,name:referenceName,data:referenceImage.toString('base64')});
    }
    assert.ok(material);
  }
  await inClass({course,teacher});
  await page.locator('#file-input').setInputFiles({name:attachmentName,mimeType:'image/png',buffer:attachmentImage});
  await page.locator('#attachment-tray').getByText(attachmentName,{exact:true}).waitFor();
  if(material)await readReference(material.id,crop);
  const before=a.calls.length;
  await page.locator('#message-input').fill(problemText(id));
  const sent=postResponse('/api/messages');
  await page.locator('#send-button').click();
  const response=await sent;
  const body=await response.json();
  assert.ok(response.ok(),JSON.stringify(body));
  const run=await waitRun(body.runId);
  assert.equal(run.status,'error',JSON.stringify({error:run.error,evidence:run.evidence}));
  assert.equal(a.calls.length,before+1,run.error);
  const original=app.store.getMessage(teacher.id,run.userMessageId);
  const [attachment]=original.attachments,[ref]=original.references;
  assert.equal(attachment.sha256,sha256(attachmentImage));
  assert.deepEqual(await readFile(attachment.path),attachmentImage);
  assert.equal(Boolean(ref),Boolean(reference));
  if(crop){
    assert.equal(ref.comment,referenceComment);
    assert.ok(ref.region);
  }
  const imagePaths=[attachment.path,original.submission.imagePath,...(ref?[ref.imagePath]:[])];
  const images=await Promise.all(imagePaths.map(file=>readFile(file)));
  const hashes=images.map(sha256).sort();
  assert.deepEqual(imageHashes(a.calls.at(-1)),hashes);
  return {id,course,teacher,run,original,attachment,ref,material,source,imagePaths,hashes,images};
}

async function openContinuation(fixture) {
  await inClass(fixture);
  await article(fixture).getByRole('button',{name:'继续这次辅导'}).click();
  await dialog().waitFor();
}

async function confirm(fixture) {
  const waiting=postResponse(retryRoute(fixture));
  await confirmButton().click();
  const response=await waiting;
  return {status:response.status(),body:await response.json()};
}

async function rejectedWithoutInference(fixture,before) {
  const response=await confirm(fixture);
  assert.equal(response.status,422,JSON.stringify(response));
  assert.equal(response.body.code,'CONTINUATION_EVIDENCE_UNAVAILABLE');
  assert.match(response.body.error,evidenceIssue);
  assert.match(response.body.error,unavailable);
  await dialog().getByRole('status').filter({hasText:response.body.error}).waitFor();
  assert.equal(b.calls.length,before);
  const successor=Object.values(app.store.getSnapshot().runs).find(run=>run.retryOf===fixture.run.id);
  assert.equal(successor,undefined,'证据校验拒绝后保留可恢复的原轮');
  return response;
}

async function blockedInPreview(fixture,before) {
  await openContinuation(fixture);
  const status=dialog().getByRole('status');
  const issue=await status.innerText();
  assert.match(issue,evidenceIssue);
  assert.match(issue,unavailable);
  assert.equal(await confirmButton().count(),0);
  assert.equal(b.calls.length,before);
  return issue;
}

async function verifyHistory(fixture,{attachmentStatus=200,screenshot=true,structured=true}={}) {
  await article(fixture).getByText(problemText(fixture.id),{exact:true}).waitFor();
  const url=await article(fixture).getByRole('link',{name:attachmentName}).getAttribute('href');
  const attachmentResponse=await page.request.get(new URL(url,base).href);
  assert.equal(attachmentResponse.status(),attachmentStatus);
  if(attachmentStatus===200)assert.deepEqual(await attachmentResponse.body(),attachmentImage);
  else assert.match((await attachmentResponse.json()).error,unavailable);
  await article(fixture).getByRole('button',{name:'查看当时板书'}).click();
  const history=page.getByRole('dialog',{name:'当时的板书'});
  if(structured)await history.getByText(boardText(fixture.id),{exact:true}).waitFor();
  if(structured)await history.getByRole('button',{name:'发送时的画面'}).click();
  if(screenshot){
    const image=history.locator('.snapshot-preview');
    await image.evaluate(img=>img.decode());
    const src=await image.getAttribute('src');
    assert.deepEqual(await (await page.request.get(new URL(src,base).href)).body(),fixture.images[1]);
  }else await history.getByText('发送时的图片暂时无法读取。').waitFor();
  await page.keyboard.press('Escape');
  return {attachmentStatus,structuredBoard:structured,screenshotReadable:screenshot};
}

async function unavailableReader(fixture) {
  const link=article(fixture).getByRole('link',{name:attachmentName});
  const url=new URL(await link.getAttribute('href'),base).href;
  const preview=page.waitForResponse(res=>res.url().startsWith(url+'/page?'));
  await link.click();
  const response=await preview;
  assert.equal(response.status(),409);
  const sheet=page.locator('[data-reader-sheet]');
  await sheet.getByRole('button',{name:'重试',exact:true}).waitFor();
  assert.match(await sheet.innerText(),/预览未能打开/);
  assert.equal(await sheet.locator('img').count(),0);
  await page.locator('[data-reader-close]').click();
  return response.status();
}

try{
  await api('/api/settings',{id:'new',protocol:'anthropic-messages',baseUrl:a.url,model:'vision-a',apiKey:'local-synthetic-a',supportsImages:true});
  browser=await chromium.launch();
  summary.chromium=browser.version();
  const context=await browser.newContext({viewport:{width:1420,height:930},serviceWorkers:'block'});
  await context.route('**/*',route=>{
    const url=new URL(route.request().url());
    return url.origin===base||['blob:','data:'].includes(url.protocol)?route.continue():route.abort();
  });
  page=await context.newPage();
  const pageErrors=[];
  page.on('pageerror',error=>pageErrors.push(error.message));
  const attachment=await originalTurn('attachment-before-preview');
  const missing=await originalTurn('missing-attachment');
  const cropped=await originalTurn('reference-after-preview',{reference:true,crop:true});
  const direct=await originalTurn('direct-reference-before-preview',{reference:true});
  const screenshot=await originalTurn('board-screenshot-after-preview');
  const legacy=await originalTurn('legacy-screenshot-only');
  const legacyDigest=await originalTurn('legacy-original-digest-in-capture-metadata');
  const legacyScan=await originalTurn('legacy-scanned-exercise-with-caption');
  await app.store.mutate(draft=>{
    for(const fixture of [legacyDigest,legacyScan]){
      const run=draft.runs[fixture.run.id];
      const original=draft.messages[fixture.teacher.id].find(message=>message.id===fixture.original.id);
      const submission=original.submission;
      delete submission.imageSha256;
      if(fixture===legacyScan){
        const paper=submission.board.pages.find(page=>page.id===submission.pageId);
        const [scan]=original.attachments;
        paper.blocks.push({id:'scan',type:'image',url:scan.url,title:'完整题面只在原图中'});
        delete original.attachments;
      }
      Object.assign(run,{status:'complete',submission,evidence:[
        {type:'status',status:'lesson_review',phase:'unresolved'},
      ]});
    }
  });
  const scanMetadataPath=legacyScan.original.submission.imagePath.replace(/\.png$/,'.json');
  const scanMetadata=JSON.parse(await readFile(scanMetadataPath,'utf8'));
  delete scanMetadata.imageSha256;
  scanMetadata.board=app.store.getRun(legacyScan.run.id).submission.board;
  await writeFile(scanMetadataPath,JSON.stringify(scanMetadata));
  const replacementRace=await originalTurn('managed-replacement-then-confirmation-race',{reference:true,fromDirectory:true});
  await app.store.mutate(draft=>{
    const saved=draft.messages[legacy.teacher.id].find(item=>item.id===legacy.original.id);
    saved.submission={imageUrl:saved.submission.imageUrl};
    delete draft.runs[legacy.run.id].submission;
    delete draft.runs[legacy.run.id].submissionDraft;
    // An old full-image citation can be verified using its saved source digest.
    const compatible=draft.messages[replacementRace.teacher.id].find(item=>item.id===replacementRace.original.id);
    delete compatible.references[0].imageSha256;
    // Old attachment records can retain just the original name, URL, and hash.
    const [file]=compatible.attachments;
    file.originalName=file.name;
    file.href=file.url;
    for(const key of ['name','url','mime','path'])delete file[key];
  });
  await unlink(legacy.original.submission.imagePath.replace(/\.png$/,'.json'));
  await api('/api/settings',{id:'new',protocol:'anthropic-messages',baseUrl:b.url,model:'vision-b',apiKey:'local-synthetic-b',supportsImages:true});
  await page.reload();
  assert.equal(b.calls.length,0);

  await writeFile(attachment.attachment.path,overwritten);
  const changed=await blockedInPreview(attachment,0);
  assert.match(changed,/原附件/);
  await checkpoint('attachment-changed-before-preview');
  await page.keyboard.press('Escape');
  const changedHistory=await verifyHistory(attachment,{attachmentStatus:409});
  await record(attachment.id,{issue:changed,history:{...changedHistory,readerStatus:await unavailableReader(attachment)},
    originalSha256:sha256(attachmentImage),writtenSha256:sha256(overwritten),targetRequests:b.calls.length});

  await unlink(missing.attachment.path);
  const gone=await blockedInPreview(missing,0);
  assert.match(gone,/原附件.*缺失/);
  await page.keyboard.press('Escape');
  await record(missing.id,{issue:gone,history:await verifyHistory(missing,{attachmentStatus:404}),targetRequests:b.calls.length});

  await openContinuation(cropped);
  await confirmButton().waitFor();
  await writeFile(cropped.ref.imagePath,overwritten);
  const croppedRejection=await rejectedWithoutInference(cropped,0);
  assert.match(croppedRejection.body.error,/原资料引用/);
  await checkpoint('cropped-reference-changed-after-preview');
  await page.keyboard.press('Escape');
  await record(cropped.id,{...croppedRejection,history:await verifyHistory(cropped),originalSha256:sha256(cropped.images[2]),
    writtenSha256:sha256(overwritten),targetRequests:b.calls.length});

  await writeFile(direct.material.path,overwritten);
  const directChanged=await blockedInPreview(direct,0);
  assert.match(directChanged,/原资料引用/);
  await page.keyboard.press('Escape');
  await record(direct.id,{issue:directChanged,history:await verifyHistory(direct),targetRequests:b.calls.length});

  await openContinuation(screenshot);
  await confirmButton().waitFor();
  await writeFile(screenshot.original.submission.imagePath,overwritten);
  const screenshotRejection=await rejectedWithoutInference(screenshot,0);
  assert.match(screenshotRejection.body.error,/板书截图/);
  await checkpoint('board-screenshot-changed-after-preview');
  await page.keyboard.press('Escape');
  await record(screenshot.id,{...screenshotRejection,history:await verifyHistory(screenshot,{screenshot:false}),
    originalSha256:sha256(screenshot.images[1]),writtenSha256:sha256(overwritten),targetRequests:b.calls.length});

  const unverified=await blockedInPreview(legacy,0);
  assert.match(unverified,/板书截图/);
  await page.keyboard.press('Escape');
  await record(legacy.id,{issue:unverified,history:await verifyHistory(legacy,{structured:false}),targetRequests:b.calls.length});

  const digestMetadataPath=legacyDigest.original.submission.imagePath.replace(/\.png$/,'.json');
  const digestMetadata=JSON.parse(await readFile(digestMetadataPath,'utf8'));
  await writeFile(digestMetadataPath,JSON.stringify({...digestMetadata,id:legacyScan.run.id}));
  const wrongCapture=await blockedInPreview(legacyDigest,0);
  assert.match(wrongCapture,/板书截图.*无法核对原提交/);
  await page.keyboard.press('Escape');
  await writeFile(digestMetadataPath,JSON.stringify(digestMetadata));
  await openContinuation(legacyDigest);
  await confirmButton().waitFor();
  await dialog().getByText(/、提交时的板书截图/).waitFor();
  await writeFile(legacyDigest.original.submission.imagePath,overwritten);
  const legacyDigestRejection=await rejectedWithoutInference(legacyDigest,0);
  assert.match(legacyDigestRejection.body.error,/板书截图.*已变更/);
  await page.keyboard.press('Escape');
  assert.match(await blockedInPreview(legacyDigest,0),/板书截图.*已变更/);
  await page.keyboard.press('Escape');
  await record(legacyDigest.id,{...legacyDigestRejection,wrongCapture,targetRequests:b.calls.length});

  const unverifiedScan=await blockedInPreview(legacyScan,0);
  assert.match(unverifiedScan,/板书截图.*没有保存可校验的原件版本/);
  await page.keyboard.press('Escape');
  await record(legacyScan.id,{issue:unverifiedScan,targetRequests:b.calls.length});

  // An available original still works after a blocked confirmation. The crop
  // is a derived PNG with its own digest and the saved student annotation.
  await writeFile(cropped.ref.imagePath,cropped.images[2]);
  await openContinuation(cropped);
  const recovered=await confirm(cropped);
  assert.equal(recovered.status,200,JSON.stringify(recovered));
  const completedCrop=await waitRun(recovered.body.runId);
  assert.equal(completedCrop.status,'complete',completedCrop.error);
  assert.equal(b.calls.length,1);
  assert.deepEqual(imageHashes(b.calls[0]),cropped.hashes);
  assert.ok(JSON.stringify(b.calls[0]).includes(referenceComment));
  await record('restored-cropped-reference',{runId:completedCrop.id,originalImageHashes:cropped.hashes,targetImageHashes:imageHashes(b.calls[0])});

  const {source,course,teacher,original}=replacementRace;
  await writeFile(source.filename,replacement);
  const updated=await archiveCollection(app.store,{directory:source.directory,courseId:course.id});
  assert.notEqual(updated.id,source.imported.id);
  const current=app.store.getCourse(course.id).materials.find(file=>file.name===referenceName);
  assert.notEqual(current.id,replacementRace.material.id);
  assert.deepEqual(await (await page.request.get(new URL(current.url,base).href)).body(),replacement);
  assert.deepEqual(await readFile(replacementRace.ref.imagePath),referenceImage);
  const live=app.store.getBoard(teacher.id);
  live.pages[0].notes[0].text='后来编辑的板书 LATER-LIVE-NOTICE';
  await api('/api/boards/'+teacher.id,{board:live,expectedVersion:live.version});
  await inClass(replacementRace);
  const legacyAttachmentHistory=await verifyHistory(replacementRace);
  await openContinuation(replacementRace);
  const scope=await dialog().innerText();
  for(const value of [b.url,'vision-b','附件','资料','引用','板书截图'])assert.ok(scope.includes(value),scope);
  const beforeRace=b.calls.length;
  assert.equal(beforeRace,1);

  // Once the confirmation has selected its bytes, mirror independent local
  // edits before the native runtime opens its short-lived continuation session.
  const saveRun=app.store.saveRun;
  let rewritten=false;
  app.store.saveRun=async run=>{
    if(!rewritten&&run.continuation&&run.retryOf===replacementRace.run.id){
      // The managed source archive is read-only to ordinary app actions.
      // Simulate its local owner's explicit edit to this synthetic file.
      await chmod(replacementRace.ref.imagePath,0o600);
      await Promise.all(replacementRace.imagePaths.map(file=>writeFile(file,overwritten)));
      rewritten=true;
    }
    return saveRun(run);
  };
  b.steps.push({tool:'board_read',input:{view:'marks'}});
  let accepted;
  try{
    accepted=await confirm(replacementRace);
    assert.equal(accepted.status,200,JSON.stringify(accepted));
    const finished=await waitRun(accepted.body.runId);
    assert.equal(finished.status,'complete',finished.error);
    const reply=page.locator('[data-message-id="'+finished.assistantMessageId+'"]');
    await reply.getByRole('button',{name:'查看原问题'}).click();
    await page.waitForURL('**/#chat/'+encodeURIComponent(teacher.id)+'/'+original.id);
    await article(replacementRace).getByText(problemText(replacementRace.id),{exact:true}).waitFor();
  }finally{
    app.store.saveRun=saveRun;
  }
  assert.ok(rewritten);
  const raceRequests=b.calls.slice(beforeRace);
  assert.equal(raceRequests.length,2);
  assert.deepEqual(await Promise.all(replacementRace.imagePaths.map(file=>readFile(file).then(sha256))),
    replacementRace.imagePaths.map(()=>sha256(overwritten)));
  for(const call of raceRequests){
    assert.deepEqual(imageHashes(call),replacementRace.hashes);
    const wire=JSON.stringify(call);
    assert.ok(wire.includes(problemText(replacementRace.id)));
    assert.ok(wire.includes(boardText(replacementRace.id)));
    assert.ok(!wire.includes('LATER-LIVE-NOTICE'));
    assert.deepEqual(call.tools.map(tool=>tool.name).sort(),['board_read']);
  }
  assert.equal(app.store.getMessages(teacher.id).filter(item=>item.text===problemText(replacementRace.id)).length,1);
  const persisted=app.store.getMessage(teacher.id,original.id);
  assert.deepEqual(persisted.submission,original.submission);
  assert.deepEqual(app.store.getBoard(teacher.id).pages,live.pages);
  await checkpoint('original-question-after-verified-continuation');
  await record(replacementRace.id,{runId:accepted.body.runId,originalImageHashes:replacementRace.hashes,
    overwrittenSha256:sha256(overwritten),latestLibrarySha256:sha256(replacement),legacyAttachmentHistory,
    targetRequests:raceRequests.map(call=>({imageHashes:imageHashes(call),
      tools:call.tools.map(tool=>tool.name)})),postConfirmationMutation:rewritten});
  assert.deepEqual(pageErrors,[]);
  console.log('Continuation evidence:',root);
}catch(error){
  if(page)await checkpoint('failure').catch(()=>{});
  console.error('Continuation evidence:',root);
  throw error;
}finally{
  await browser?.close();
  await app.close();
  await Promise.all([a.close(),b.close()]);
}
