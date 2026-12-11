import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import http from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createRequire} from 'node:module';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

// A text page with a blue figure, then a scanned-only page with a red raster.
// Distinct physical pages let the test verify content, not just attachment count.
function scannedHandout(rgb='FF0000') {
  const contents=[
    '0 0 1 rg 24 24 36 36 re f BT /F1 12 Tf 12 78 Td (First page) Tj ET',
    'q 36 0 0 36 24 24 cm BI /W 1 /H 1 /CS /RGB /BPC 8 /F /AHx ID '+rgb+'> EI Q',
  ];
  const page=stream=>'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << /Font << /F1 5 0 R >> >> /Contents '+stream+' 0 R >>';
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',page(6),page(7),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',...contents.map(c=>'<< /Length '+c.length+' >>\nstream\n'+c+'\nendstream')];
  let pdf='%PDF-1.4\n';const offsets=[];
  for(const [i,object] of objects.entries()){offsets.push(pdf.length);pdf+=(i+1)+' 0 obj\n'+object+'\nendobj\n';}
  const start=pdf.length;
  pdf+='xref\n0 8\n0000000000 65535 f \n'+offsets.map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')+'trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n'+start+'\n%%EOF';
  return Buffer.from(pdf).toString('base64');
}

const sharp=createRequire(new URL('../.runtime/package.json',import.meta.url))('sharp');
async function signatures(request) {
  const result=[];
  for(const part of request.messages.flatMap(m=>Array.isArray(m.content)?m.content:[])){
    if(part.type!=='image')continue;
    const data=await sharp(Buffer.from(part.source.data,'base64')).ensureAlpha().raw().toBuffer();
    let red=0,blue=0;
    for(let i=0;i<data.length;i+=4){
      if(data[i]>200 && data[i+1]<80 && data[i+2]<80)red++;
      if(data[i]<80 && data[i+1]<80 && data[i+2]>200)blue++;
    }
    result.push(red>100?'red':blue>100?'blue':'other');
  }
  return result;
}

for(const vision of [true,false])test('PDF 工具在当前私教或群成员的下一步发送正确物理页，视觉支持='+vision,{timeout:30000},async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'mentory-model-reader-'));
  const keyFile=path.join(dir,'test-key');await writeFile(keyFile,'offline-scan-fixture',{mode:0o600});
  const model=vision?'deepseek-flash':'deepseek-v4-pro',queue=[],wire=[];
  const provider=http.createServer(async(req,res)=>{
    if(!req.url.endsWith('/messages')){res.writeHead(200,{'content-type':'application/json'});return res.end(JSON.stringify({data:[{id:model}]}));}
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);
    if(!body.tools?.length)return respond(res,{text:'试题'});
    wire.push(body);respond(res,queue.shift()||{text:'未预期的调用'});
  });
  let app;
  t.after(async()=>{try{await app?.close();}finally{provider.closeAllConnections();await new Promise(resolve=>provider.close(resolve));await rm(dir,{recursive:true,force:true});}});
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  app=await createApp({lessonReview:false,port:0,dataDir:path.join(dir,'learning'),keyFile,model,baseUrl:'http://127.0.0.1:'+provider.address().port,
    snapshotService:{capture:async(draft,{id})=>({id,pageId:draft.pageId,board:draft.board})}});
  const base=await app.listen();
  const {course,teacher}=await app.store.createCourse({name:'读图课'});
  const second=await app.store.addCourseTeacher(course.id,{name:'另一位老师'});
  const foreign=await app.store.createCourse({name:'无关课程'});
  const group=await app.store.createGroup(course.id,{teacherIds:[teacher.id,second.id],name:'读题讨论'});
  const upload=(courseId,name,rgb)=>app.store.uploadMaterial({courseId,name,data:scannedHandout(rgb)});
  const own=await upload(course.id,'图像作业.pdf');
  // The unrelated course has a different raster and a different content ID.
  const other=await upload(foreign.course.id,'课外图像作业.pdf','00FF00');assert.notEqual(other.id,own.id);
  const call=input=>({tool:'read_course_material',input});
  const scan=call({fileId:own.id,page:2});
  const explicit=call({fileId:own.id,page:1,includeImage:true});
  const wrong=call({fileId:other.id,courseId:foreign.course.id,page:2});
  async function turn(teacherId,text,steps,member){
    const start=wire.length;queue.push(...steps);
    const response=await fetch(base+'/api/messages',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({teacherId,text,
      ...(member?{contextReferences:[{type:'teacher',id:member}]}:{})})});
    const sent=await response.json();assert.ok(response.ok,sent.error);
    for(let i=0;i<500;i++){if(!['capturing','queued','running'].includes(app.store.getRun(sent.runId).status))break;await delay(20);}
    const run=app.store.getRun(sent.runId);assert.equal(run.status,'complete',run.error);
    assert.equal(wire.length-start,steps.length);assert.equal(queue.length,0);
    return wire.slice(start);
  }
  const say={text:'已按本次可见内容答复。'};
  const direct=await turn(teacher.id,'请读两页题面。',[wrong,scan,explicit,say]);
  assert.match(JSON.stringify(direct[1].messages),/未找到此资料/);
  assert.match(JSON.stringify(direct[2].messages),vision?/delivered/:/unavailable/);
  assert.match(JSON.stringify(direct[3].messages),/First page/);
  assert.deepEqual(await Promise.all(direct.map(signatures)),vision?[[],[],['red'],['red','blue']]:[[],[],[],[]]);
  // Each real member receives the same source file through its own group
  // session. The next named reader must not inherit either private images
  // or the previous member's deferred image.
  const inRoom=await turn(group.id,'请先看第二页。',[scan,say],teacher.id);
  assert.deepEqual(await Promise.all(inRoom.map(signatures)),vision?[[],['red']]:[[],[]]);
  assert.match(JSON.stringify(inRoom[1].messages),vision?/delivered/:/unavailable/);
  const nextReader=await turn(group.id,'请另一位老师看看第一页。',[explicit,say],second.id);
  assert.deepEqual(await Promise.all(nextReader.map(signatures)),vision?[[],['blue']]:[[],[]]);
});
