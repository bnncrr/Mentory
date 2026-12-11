import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import http from 'node:http';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

const png='iVBORw0KGgoAAAANSUhEUgAAAAwAAAAMCAYAAABWdVznAAAAJklEQVR4AZXBAQEAAAiAIPP/5+qCMPsIJJJIIokkkkgiiSSSSKIDOz0EFAnPzXAAAAAASUVORK5CYII=';
const marker={question:'ORIGINAL-QUESTION',paper:'FROZEN-BOARD',attachment:'FROZEN-TEXT-ATTACHMENT',reference:'FROZEN-MATERIAL-REFERENCE',
  native:'LATER-NATIVE-QUESTION',reply:'LATER-NATIVE-REPLY',board:'LATER-LIVE-BOARD',record:'LATER-RECORD',
  memory:'LATER-PERSONAL-MEMORY',instructions:'LATER-WORKSPACE-INSTRUCTIONS',continued:'INDEPENDENT-REPLY'};

async function endpoint() {
  const calls=[],steps=[];
  const server=http.createServer(async(req,res)=>{
    if(!new URL(req.url,'http://127.0.0.1').pathname.endsWith('/messages'))return res.end('{}');
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);
    calls.push({body,headers:req.headers});
    const step=steps.shift();
    if(step===401){
      res.writeHead(401,{'content-type':'application/json'});
      return res.end(JSON.stringify({error:{type:'authentication_error',message:'HTTP 401 synthetic'}}));
    }
    return respond(res,step??{text:'UNEXPECTED-REQUEST'});
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  return {calls,steps,url:'http://127.0.0.1:'+server.address().port,close:async()=>{
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  }};
}

test('换连接独立续答只发送原题与冻结证据，重启和重复确认保留原轮及已提交的改动',{timeout:45000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mentory-continuation-')),dataDir=join(dir,'data');
  const a=await endpoint(),b=await endpoint();
  let app,url,browser,page,regionRenders=0;
  t.after(async()=>{
    await browser?.close();
    await app?.close();
    await Promise.all([a.close(),b.close()]);
    await rm(dir,{recursive:true,force:true});
  });
  const capture=async ({board,pageId},{id})=>{
    const imagePath=join(dataDir,'submissions',id+'.png');
    const bytes=Buffer.from(png,'base64');
    await mkdir(join(dataDir,'submissions'),{recursive:true});
    await writeFile(imagePath,bytes);
    return {id,board,pageId,imagePath,imageSha256:createHash('sha256').update(bytes).digest('hex'),imageUrl:'/files/submissions/'+id+'.png'};
  };
  await writeFile(join(dir,'synthetic-key'),'synthetic-local-only');
  const sharp=createRequire(import.meta.url)('../.runtime/node_modules/sharp');
  const pictureBytes=await sharp({create:{width:18,height:16,channels:3,background:'#4ca6ff'}}).png().toBuffer();
  const start=async()=>{
    const renderSubmittedRegion=async()=>{
      regionRenders++;
      return {bytes:pictureBytes,region:{x:0,y:0,width:18,height:16}};
    };
    app=await createApp({port:0,dataDir,keyFile:join(dir,'synthetic-key'),baseUrl:a.url,lessonReview:false,snapshotService:{capture,renderSubmittedRegion}});
    url=await app.listen();
  };
  const request=async (path,input,method=input===undefined?'GET':'POST')=>{
    const res=await fetch(url+path,{method,headers:{'content-type':'application/json'},body:input===undefined?undefined:JSON.stringify(input)});
    return {status:res.status,value:await res.json()};
  };
  const api=async(path,input,method)=>{
    const {status,value}=await request(path,input,method);
    assert.ok(status<300,JSON.stringify(value));return value;
  };
  const finished=async id=>{
    for(let n=0;n<500;n++){
      const run=app.store.getRun(id);
      if(run&&['complete','interrupted','cancelled','error'].includes(run.status)){
        await delay(25);
        return run;
      }
      await delay(20);
    }
    assert.fail('等待课堂回复超时 '+id);
  };
  const config=(id,engine,model,supportsImages)=>api('/api/settings',{id,protocol:'anthropic-messages',baseUrl:engine.url,model,supportsImages});
  const retry=id=>'/api/runs/'+id+'/retry';
  const submission=(teacherId,run)=>app.store.getMessage(teacherId,run.userMessageId).submission;

  await start();
  const profileA=await config('new',a,'vision-a',true);
  const {course,teacher}=await api('/api/courses',{name:'隔离课堂'});
  const archive=await api('/api/courses',{name:'用于归档的课程'});
  const archiveRetry=await api('/api/courses',{name:'用于原连接重试的课程'});
  const board=app.store.getBoard(teacher.id);
  board.pages[0].notes.push({id:'frozen-note',text:marker.paper,x:25,y:45,color:'#112233'});
  const attach=async(name,data)=>api('/api/upload',{teacherId:teacher.id,name,data});
  const textFile=await attach('附件.txt',Buffer.from(marker.attachment).toString('base64'));
  const picture=await attach('原图.png',pictureBytes.toString('base64'));
  const reference=await attach('引用.txt',Buffer.from(marker.reference).toString('base64'));
  a.steps.push({tool:'board_write',input:{blockId:'preserved',markdown:'已经成功保存的板书'}},
    {tool:'record_learning',input:{summary:'已经成功保存的学习记录'}},401);
  const ask=(text,more={})=>api('/api/messages',{teacherId:teacher.id,text,...more});
  const old=await finished((await ask(marker.question,{submission:{board},attachments:[textFile.id,picture.id],references:[{materialId:reference.id,scope:'file'}]})).runId);
  assert.equal(old.status,'error',old.error);
  assert.equal(old.evidence.filter(item=>item.status==='completed'&&['board_write','record_learning'].includes(item.name)).length,2,
    JSON.stringify({error:old.error,steps:a.steps.length,tools:old.evidence.filter(item=>item.type==='tool')}));
  assert.equal(app.store.getTurnRecords(teacher.id,old.id).length,1);
  assert.ok(app.store.getBoard(teacher.id).pages[0].blocks.some(block=>block.id==='preserved'));
  const originalScreenshot=await readFile(submission(teacher.id,old).imagePath);
  const oldArchiveQuestion='请将指定合成课程归档 ORIGINAL-ARCHIVE';
  a.steps.push({tool:'course_directory',input:{action:'archive',courseId:archive.course.id}},401);
  const failedArchive=await finished((await api('/api/messages',{teacherId:'advisor',text:oldArchiveQuestion})).runId);
  assert.equal(failedArchive.status,'error',failedArchive.error);
  assert.equal(app.store.getCourse(archive.course.id).archived,true);
  await api('/api/courses/'+archive.course.id+'/archive',{archived:false});
  const archiveStep={tool:'course_directory',input:{action:'archive',courseId:archiveRetry.course.id}};
  a.steps.push(archiveStep,401);
  const repeatArchive=await finished((await api('/api/messages',{teacherId:'advisor',text:'请归档另一门合成课程 ORDINARY-ARCHIVE'})).runId);
  assert.equal(repeatArchive.status,'error',repeatArchive.error);
  assert.equal(app.store.getCourse(archiveRetry.course.id).archived,true);
  await api('/api/courses/'+archiveRetry.course.id+'/archive',{archived:false});
  a.steps.push(archiveStep,{text:'原来的归档请求已有保存回执'});
  assert.equal((await finished((await api(retry(repeatArchive.id),{})).runId)).status,'complete');
  assert.equal(app.store.getCourse(archiveRetry.course.id).archived,false,'普通重试复用回执，保留归档后发生的恢复操作');
  const replay=a.calls.at(-1).body.messages.flatMap(message=>message.content).filter(block=>block.type==='tool_result').at(-1);
  const replayText=typeof replay.content==='string'?replay.content:replay.content.map(block=>block.text).join('');
  assert.deepEqual(JSON.parse(replayText),{courseId:archiveRetry.course.id,archived:false,replayed:true});

  const currentBoard=app.store.getBoard(teacher.id);
  currentBoard.pages[0].notes[0].text=marker.board;
  await api('/api/boards/'+teacher.id,{board:currentBoard,expectedVersion:currentBoard.version});
  const memoryApproval='请长期记住：'+marker.memory;
  a.steps.push({tool:'record_learning',input:{summary:marker.record}},
    {tool:'remember',input:{text:marker.memory}},{text:marker.reply});
  const later=await finished((await ask(marker.native+'。'+memoryApproval)).runId);
  assert.equal(later.status,'complete',later.error);
  assert.ok(later.evidence.some(item=>item.name==='remember'&&item.status==='completed'));
  const visualModelSession=app.store.getTeacher(teacher.id).upstreamSessionId;
  await writeFile(join(course.workDir,'AGENTS.md'),'\n'+marker.instructions+'\n',{flag:'a'});
  await writeFile(join(dataDir,'AGENTS.md'),'CONTINUATION-GLOBAL-PRIVATE',{flag:'a'});
  await writeFile(join(teacher.instructionDir,'identity.md'),'CONTINUATION-TEACHER-IDENTITY',{flag:'a'});
  await writeFile(join(teacher.instructionDir,'AGENTS.md'),'CONTINUATION-TEACHER-AGENTS',{flag:'a'});
  const view=()=>api('/api/teachers/'+teacher.id);
  const oldView=(detail,id=old.userMessageId)=>detail.messages.find(message=>message.id===id);
  assert.equal(oldView(await view()).recovery.id,old.id);
  assert.equal((await request(retry(old.id),{})).value.code,'TURN_SUPERSEDED');

  const textProfile=await config('new',b,'text-b',false);
  let preview=await api(retry(old.id));
  assert.match(preview.blocked,/视觉模型/);
  const confirmation=({connectionId,modelRevision,modelSelection})=>({continuation:{connectionId,modelRevision,modelSelection}});
  assert.equal((await request(retry(old.id),confirmation(preview))).status,422);
  await config(textProfile.id,b,'vision-b',true);
  assert.equal((await request(retry(old.id),confirmation(preview))).value.code,'MODEL_SETTINGS_CHANGED');
  preview=await api(retry(old.id));
  assert.ok(preview.historical);
  const wrongTarget=confirmation(preview);
  wrongTarget.continuation.connectionId='no-longer-the-selected-connection';
  assert.equal((await request(retry(old.id),wrongTarget)).value.code,'MODEL_CONNECTION_CHANGED');
  assert.equal(preview.blocked,null);
  assert.deepEqual(preview.scope,{attachments:true,references:true,board:true,screenshot:true,identity:true,rules:true});
  const boardBefore=app.store.getBoard(teacher.id),recordsBefore=app.store.getTurnRecords(teacher.id,old.id);
  const contextBefore=app.store.getRecentClassroomExchanges(course.id,teacher.id);
  await app.close();
  await start();
  assert.equal(oldView(await view()).recovery.id,old.id,'恢复入口和原证据跨重启持久化');
  assert.deepEqual(await readFile(submission(teacher.id,old).imagePath),originalScreenshot);

  let runId;
  b.steps.push({tool:'board_read',input:{source:'live',messageId:later.userMessageId,focusMarkId:'frozen-note'}},{text:marker.continued});
  if(process.env.MENTORY_CONTINUATION_BROWSER==='1'){
    process.env.PLAYWRIGHT_BROWSERS_PATH=resolve('.tools/browsers');
    const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
    browser=await chromium.launch();
    page=await browser.newPage();
    await page.goto(url+'/#chat/'+encodeURIComponent(teacher.id));
    const original=page.locator('[data-message-id="'+old.userMessageId+'"]');
    await original.getByRole('button',{name:'查看当时板书'}).click();
    await page.getByRole('heading',{name:/提交时|当时/}).waitFor();
    await page.keyboard.press('Escape');
    await original.getByRole('button',{name:'继续这次辅导'}).click();
    const dialog=page.getByRole('dialog');
    await dialog.getByRole('heading',{name:'独立续答原问题'}).waitFor();
    const text=await dialog.innerText();
    for(const item of [b.url,'vision-b','板书截图','附件'])assert.ok(text.includes(item),item);
    assert.equal(b.calls.length,0,'打开确认未向目标发送原题');
    const response=page.waitForResponse(response=>response.url()===url+retry(old.id)&&response.request().method()==='POST');
    await dialog.getByRole('button',{name:'确认并独立续答'}).click();
    const result=await response,body=await result.json();
    assert.ok(result.ok(),JSON.stringify(body));runId=body.runId;
  }else{
    const pair=await Promise.all([0,1].map(()=>api(retry(old.id),confirmation(preview))));
    assert.equal(pair[0].runId,pair[1].runId,'重复确认只有一个运行');
    runId=pair[0].runId;
  }
  const resumed=await finished(runId);
  assert.equal(resumed.status,'complete',resumed.error);
  assert.equal(resumed.retryOf,old.id);
  assert.equal(resumed.modelSelection.model,'vision-b');
  assert.equal(resumed.continuation.connectionId,preview.connectionId);
  assert.equal(resumed.continuation.modelRevision,preview.modelRevision);
  assert.notEqual(resumed.continuationSessionId,visualModelSession);
  assert.equal(app.store.getTeacher(teacher.id).upstreamSessionId,visualModelSession);
  assert.equal(app.store.turnOrigin(resumed.id),old.id);
  const after=await view();
  assert.equal(after.messages.filter(message=>message.role==='user'&&message.text===marker.question).length,1);
  assert.equal(oldView(after).recovery,undefined);
  assert.equal(after.messages.find(message=>message.id===resumed.assistantMessageId).continuationOf,old.userMessageId);
  assert.deepEqual(app.store.getBoard(teacher.id),boardBefore);
  assert.equal(JSON.stringify(app.store.getTurnRecords(teacher.id,old.id)),JSON.stringify(recordsBefore));
  assert.deepEqual(app.store.getRecentClassroomExchanges(course.id,teacher.id),contextBefore);
  if(page){
    const reply=page.locator('[data-message-id="'+resumed.assistantMessageId+'"]');
    await reply.getByText('独立续答',{exact:true}).waitFor();
    await reply.getByRole('button',{name:'查看原问题'}).click();
    await page.waitForURL('**/#chat/'+encodeURIComponent(teacher.id)+'/'+old.userMessageId);
  }
  assert.equal(b.calls.length,2);
  for(const {body,headers} of b.calls){
    const wire=JSON.stringify(body);
    for(const required of [marker.question,marker.attachment,marker.reference,marker.paper,png,pictureBytes.toString('base64'),'CONTINUATION-TEACHER-IDENTITY'])assert.ok(wire.includes(required),required);
    for(const excluded of [marker.native,marker.reply,marker.board,marker.record,marker.memory,marker.instructions,'CONTINUATION-GLOBAL-PRIVATE','CONTINUATION-TEACHER-AGENTS',dataDir]){
      const at=wire.indexOf(excluded);
      assert.equal(at,-1,at<0?undefined:wire.slice(Math.max(0,at-130),at+excluded.length+100));
    }
    assert.deepEqual(body.tools.map(tool=>tool.name).sort(),['board_read']);
    assert.ok(!JSON.stringify(headers).includes(resumed.continuationSessionId));
  }
  const receipt=b.calls[1].body.messages.flatMap(message=>message.content).find(block=>block.type==='tool_result');
  const toolBody=typeof receipt.content==='string'?receipt.content:receipt.content.map(block=>block.text).join('');
  const focused=JSON.parse(toolBody);
  assert.equal(focused.mark.text,marker.paper,'工具路由固定到原版冻结板');
  assert.equal(focused.regionImage,'unavailable');
  assert.equal(regionRenders,0,'独立续答不能从当前资料重绘原黑板局部');
  b.steps.push({text:'归档历史的独立答复'});
  const archivePreview=await api(retry(failedArchive.id));
  const archiveContinuation=await finished((await api(retry(failedArchive.id),confirmation(archivePreview))).runId);
  assert.equal(archiveContinuation.status,'complete',archiveContinuation.error);
  assert.equal(app.store.getCourse(archive.course.id).archived,false);
  assert.deepEqual((b.calls.at(-1).body.tools??[]).map(tool=>tool.name),[]);
  assert.ok((await api('/api/state')).config.pendingConnectionConsent,'续答的窄范围确认保留普通课堂的切换确认');
  await app.close();
  await start();
  assert.equal((await api(retry(old.id),confirmation(preview))).runId,runId);
  await config(profileA.id,a,'vision-a',true);
  const nextState=await api('/api/state');
  a.steps.push({text:'当前课堂继续'});
  const next=await finished((await ask('现在继续新的课堂',{connectionConsent:nextState.config.pendingConnectionConsent?.id})).runId);
  assert.equal(next.status,'complete',next.error);
  const normal=JSON.stringify(a.calls.at(-1).body);
  assert.match(normal,new RegExp(marker.native));
  assert.match(normal,new RegExp(marker.memory));
  assert.ok(!normal.includes(marker.continued),'独立续答不会进入老师原生课的接续摘要');
  assert.equal(a.steps.length+b.steps.length,0);
});

test('同凭据普通重试先核对附件、引用和截图，只向模型发送已核对的字节',{timeout:45000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mentory-frozen-retry-')),dataDir=join(dir,'data');
  const endpointA=await endpoint();
  let app;
  t.after(async()=>{
    await app?.close();
    await endpointA.close();
    await rm(dir,{recursive:true,force:true});
  });
  const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
  const sharp=createRequire(import.meta.url)('../.runtime/node_modules/sharp');
  const image=color=>sharp({create:{width:36,height:28,channels:3,background:color}}).png().toBuffer();
  const [originalAttachment,originalReference,changed]=await Promise.all(['#17648a','#8844af','#fde34b'].map(image));
  let regionRenders=0;
  const capture=async ({board,pageId},{id})=>{
    const bytes=Buffer.from(png,'base64'),imagePath=join(dataDir,'submissions',id+'.png');
    await mkdir(join(dataDir,'submissions'),{recursive:true});
    await writeFile(imagePath,bytes);
    return {id,board,pageId,imagePath,imageSha256:hash(bytes),imageUrl:'/files/submissions/'+id+'.png'};
  };
  app=await createApp({port:0,dataDir,keyFile:'',lessonReview:false,snapshotService:{capture,renderSubmittedRegion:async()=>{
    regionRenders++;
    return {bytes:changed,region:{x:0,y:0,width:36,height:28}};
  }}});
  const url=await app.listen();
  async function request(path,input){
    const response=await fetch(url+path,input===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)});
    return {status:response.status,body:await response.json()};
  }
  const post=async(path,input)=>{
    const {status,body}=await request(path,input);
    assert.ok(status<300,JSON.stringify(body));
    return body;
  };
  const finish=async id=>{
    for(let n=0;n<400;n++){
      const run=app.store.getRun(id);
      if(run&&['complete','error','cancelled','interrupted'].includes(run.status))return run;
      await delay(25);
    }
    assert.fail('等待课堂回复超时 '+id);
  };
  await post('/api/settings',{id:'new',protocol:'anthropic-messages',baseUrl:endpointA.url,apiKey:'fixture-retry-vision',model:'vision-retry',supportsImages:true});
  const {teacher}=await post('/api/courses',{name:'原提交图片核对'});
  const upload=(name,bytes)=>post('/api/upload',{teacherId:teacher.id,name,data:bytes.toString('base64')});
  const attachment=await upload('原附件.png',originalAttachment);
  const reference=await upload('原引用.png',originalReference);
  const board=app.store.getBoard(teacher.id);
  board.pages[0].notes.push({id:'original-focus',text:'原圈注',x:37,y:43,color:'#112233'});
  endpointA.steps.push(401);
  const first=await finish((await post('/api/messages',{teacherId:teacher.id,text:'RETRY-ORIGINAL-QUESTION',submission:{board},attachments:[attachment.id],
    references:[{materialId:reference.id,region:{x:0.1,y:0.1,width:0.8,height:0.8}}]})).runId);
  assert.equal(first.status,'error');
  assert.equal(first.inference?.status,'unauthorized',first.error);
  assert.equal(endpointA.calls.length,1);
  const message=app.store.getMessage(teacher.id,first.userMessageId);
  const retry='/api/runs/'+first.id+'/retry';
  assert.equal((await request(retry)).body.mode,'retry');
  const originals=await Promise.all([attachment.path,message.references[0].imagePath,message.submission.imagePath].map(async path=>({path,bytes:await readFile(path)})));
  const originalHashes=originals.map(({bytes})=>hash(bytes)).sort();
  const wireHashes=({body})=>[...new Set(body.messages.flatMap(message=>message.content).filter(block=>block.type==='image')
    .map(block=>hash(Buffer.from(block.source.data,'base64'))))].sort();
  assert.deepEqual(wireHashes(endpointA.calls[0]),originalHashes);
  for(const {path,bytes} of originals){
    await writeFile(path,changed);
    const denied=await request(retry,{});
    assert.equal(denied.status,422);
    assert.equal(denied.body.code,'RETRY_EVIDENCE_UNAVAILABLE');
    assert.match(denied.body.error,/原件已变更/);
    assert.equal(endpointA.calls.length,1,'确认失败时推理请求数不变');
    assert.equal(Object.values(app.store.getSnapshot().runs).filter(run=>run.retryOf===first.id).length,0);
    assert.deepEqual(app.store.getMessage(teacher.id,message.id),message);
    await writeFile(path,bytes);
  }
  await rm(attachment.path);
  const missing=await request(retry,{});
  assert.equal(missing.status,422);
  assert.match(missing.body.error,/原件已缺失/);
  assert.equal(endpointA.calls.length,1);
  await writeFile(attachment.path,originalAttachment);

  // Mutate all three archive files after the retry's checks and before launching the model.
  const saveRun=app.store.saveRun;
  app.store.saveRun=async run=>{
    const result=await saveRun(run);
    if(run.retryOf===first.id)await Promise.all(originals.map(({path})=>writeFile(path,changed)));
    return result;
  };
  endpointA.steps.push({tool:'board_read',input:{focusMarkId:'original-focus'}},{text:'原问题已经继续。'});
  const next=await finish((await post(retry,{})).runId);
  assert.equal(next.status,'complete',next.error);
  assert.equal(next.retryOf,first.id);
  assert.equal(regionRenders,0,'重试不能用归档目录里的后来图片重绘学生的圈注');
  assert.equal(endpointA.calls.length,3);
  for(const call of endpointA.calls.slice(1)){
    assert.match(JSON.stringify(call.body.messages),/RETRY-ORIGINAL-QUESTION/);
    assert.deepEqual(wireHashes(call),originalHashes);
  }
  assert.equal(app.store.getMessages(teacher.id).filter(message=>message.role==='user').length,1);
});
