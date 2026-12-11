import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import http from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {PNG} from 'pngjs';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

function images(request) {
  return request.messages.flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(p=>p.type==='image').map(p=>Buffer.from(p.source.data,'base64'));
}
function redPixels(bytes) {
  const {width,height,data}=PNG.sync.read(bytes);
  let pixels=0;
  for(let i=0;i<data.length;i+=4)if(data[i]>160 && data[i+1]<110 && data[i+2]<120 && data[i+3]===255)pixels++;
  return {width,height,pixels};
}
const toolResults=request=>request.messages.flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(p=>p.type==='tool_result');

for(const vision of [true,false])test('学生发送顶部窗口后按标记读取页底手写，实际图片传输，视觉支持='+vision,{timeout:60000},async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'mentory-mark-wire-'));
  const keyFile=path.join(dir,'test-key');
  await writeFile(keyFile,'offline-board-mark',{mode:0o600});
  let app;
  const calls=[],wire=[];
  const model=vision?'deepseek-flash':'deepseek-v4-pro';
  const provider=http.createServer(async(req,res)=>{
    if(!req.url.endsWith('/messages')){res.writeHead(200,{'content-type':'application/json'});return res.end(JSON.stringify({data:[{id:model}]}));}
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);if(!body.tools?.length)return respond(res,{text:'板书'});
    const call=calls[wire.length];wire.push(body);respond(res,call?{tool:'board_read',input:call}:{text:'我已核对这次提交。'});
  });
  t.after(async()=>{try{await app?.close();}finally{provider.closeAllConnections();await new Promise(resolve=>provider.close(resolve));await rm(dir,{recursive:true,force:true});}});
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  app=await createApp({lessonReview:false,port:0,dataDir:path.join(dir,'learning'),keyFile,model,baseUrl:'http://127.0.0.1:'+provider.address().port});
  const base=await app.listen();
  const {course,teacher}=await app.store.createCourse({name:'平面几何'});
  const peer=await app.store.addCourseTeacher(course.id,{name:'第二位老师'});
  const board=app.store.getBoard(teacher.id),sheet=board.pages[0];
  sheet.height=2600;sheet.width=1000;
  sheet.blocks=[{id:'title',type:'markdown',markdown:'画出你的三角形。'}];
  // No ID simulates an old client. A fallback ID must refer to this exact
  // stroke on both the frozen sheet and its actual reconstructed PNG.
  sheet.ink=[{kind:'pen',color:'#ef1938',width:7,points:[[400,1660],[454,1590],[508,1660],[400,1660]]}];
  const submission={board,pageId:sheet.id,captureScale:1,viewport:{width:600,height:330,scrollX:0,scrollY:0}};
  await app.store.addMessage(peer.id,{id:'private-drawing',role:'user',submission});
  await app.store.addMessage(teacher.id,{id:'teacher-drawing',role:'assistant',submission});
  const capDir=path.join(app.store.dataDir,'submissions');await mkdir(capDir,{recursive:true});
  const legacy=new PNG({width:48,height:32});legacy.data.fill(255);
  await writeFile(path.join(capDir,'legacy-only.png'),PNG.sync.write(legacy));
  await app.store.addMessage(teacher.id,{id:'legacy',role:'user',submission:{imageUrl:'/files/submissions/legacy-only.png'}});
  const focus={source:'submission',pageId:sheet.id,focusMarkId:'ink:0'};
  calls.push(focus,{...focus,messageId:'private-drawing'},{...focus,messageId:'teacher-drawing'},{...focus,messageId:'legacy'});
  const httpResult=await fetch(base+'/api/messages',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({teacherId:teacher.id,text:'我在下面手画的是什么形状？',submission})});
  const received=await httpResult.json();assert.ok(httpResult.ok,received.error);
  for(let i=0;i<500;i++){if(!['capturing','running','queued'].includes(app.store.getRun(received.runId).status))break;await delay(40);}
  const run=app.store.getRun(received.runId);assert.equal(run.status,'complete',run.error);assert.equal(wire.length,calls.length+1);
  const first=images(wire[0]),focused=images(wire[1]);
  assert.equal(first.length,vision?1:0);
  assert.equal(focused.length,vision?2:0);
  const result=JSON.stringify(toolResults(wire[1]).at(-1));
  assert.match(result,/ink:0/);assert.match(result,vision?/reconstructed/:/unavailable/);
  if(vision){
    const viewport=redPixels(first[0]), region=redPixels(focused[1]);
    assert.equal(viewport.pixels,0,'原窗口看不到页底的红色三角形');
    assert.ok(region.pixels>1000 && region.width<1000 && region.height<700,JSON.stringify(region));
    if (process.env.MINDALONG_FOCUS_EVIDENCE){
      const out=process.env.MINDALONG_FOCUS_EVIDENCE;
      await mkdir(out,{recursive:true});
      await writeFile(path.join(out,'submitted-top.png'),first[0]);await writeFile(path.join(out,'focused-ink.png'),focused[1]);
      await writeFile(path.join(out,'model-images.json'),JSON.stringify({viewport,region},null,2));
    }
  }
  for(const i of [2,3]){
    assert.equal(images(wire[i]).length,focused.length);
    assert.match(JSON.stringify(toolResults(wire[i]).at(-1)),/未找到本间课堂/);
  }
  const legacyResult=JSON.stringify(toolResults(wire[4]).at(-1));
  assert.match(legacyResult,/image-only/);assert.doesNotMatch(legacyResult,/reconstructed/);
  for(const bytes of images(wire[4]).slice(focused.length))assert.equal(redPixels(bytes).pixels,0);
});
