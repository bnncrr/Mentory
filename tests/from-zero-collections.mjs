import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {cp,mkdir,open,readFile} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {parseArgs} from 'node:util';
import {collectionManifest,inspectCollection,verifyCollection} from '../server/source-collections.mjs';
import {readNativeRoster} from '../server/advisor-memory.mjs';
import {teacherBinding} from '../server/runtime/native-ownership.mjs';
import {wireFixture} from './fixtures/tutor-wire.mjs';

const {values:{source}}=parseArgs({options:{source:{type:'string'}}});
assert.ok(source,'--source 必须指向包含四个冻结资料清单的只读工作区');
const sourceState=path.join(source,'state.json');
const stateBytes=await readFile(sourceState);
const original=JSON.parse(stateBytes);
const inventory=files=>files.map(({relative,size,sha256,asset})=>[relative,size,sha256,asset]);
const documents=files=>[...new Set(files.filter(file=>!file.asset).map(file=>file.sha256))].sort();
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const expectedCounts=new Map([['概率统计',109],['微观经济学',21],['微分方程',9],['财务会计',34]]);
const topics=[];
for(const [name,count] of expectedCounts){
  const course=original.courses.find(item=>item.name===name);
  assert.equal(course?.collections?.length,1,name);
  const directory=path.resolve(source,'courses',course.id,'source-collections',course.collections[0].id);
  const bytes=await readFile(directory+'.json');
  const manifest=JSON.parse(bytes);
  assert.equal(documents(manifest.files).length,count,name);
  const found=await inspectCollection(directory);
  assert.deepEqual(found.skipped,[],name);
  assert.deepEqual(inventory(found.files),inventory(manifest.files),name);
  topics.push({name,count,directory,manifest,total:found.files.length,manifestHash:digest(bytes)});
}

const stage=await wireFixture({inProcess:true});
const options={model:'deepseek-flash',timeoutMs:560000};
const report={ok:false,provider:'controlled wire replies through native DS Bot',workspace:stage.dataDir,courses:[]};
const receipt=(request,name)=>{
  const blocks=request.messages.flatMap(message=>Array.isArray(message.content)?message.content:[]);
  const call=blocks.findLast(block=>block.type==='tool_use'&&block.name===name);
  const result=blocks.findLast(block=>block.type==='tool_result'&&block.tool_use_id===call?.id);
  assert.ok(result&&!result.is_error,name);
  return JSON.parse(typeof result.content==='string'?result.content:result.content[0].text);
};
async function send(teacherId,text,steps){
  assert.equal(stage.queue.length,0);
  stage.queue.push(...steps);
  const submitted=await stage.api('/api/messages',{teacherId,text,requestId:randomUUID()});
  const deadline=Date.now()+560000;
  while(Date.now()<deadline){
    const run=stage.app.store.getRun(submitted.runId);
    if(['complete','error','cancelled','interrupted'].includes(run?.status)){
      assert.equal(run.status,'complete',run.error);
      assert.equal(stage.queue.length,0);
      return run;
    }
    await delay(75);
  }
  assert.fail('等待原生工具超过时限 '+submitted.runId);
}
async function advisorBinding(){
  const native=await readNativeRoster(stage.dataDir);
  const {bot}=teacherBinding(native,stage.app.store.getTeacher('advisor'));
  assert.ok(bot);
  return {botId:bot.id,sessionId:bot.sessionId??bot.id};
}

try{
  await stage.start(options);
  const initial=await stage.api('/api/state');
  const chat=await stage.api('/api/teachers/advisor');
  assert.deepEqual([initial.courses.length,initial.advisorFiles.length,chat.messages.length],[0,0,0]);
  const cleanPath=path.join(stage.directory,'clean-report.json');
  const log=await open(cleanPath,'wx',0o600);
  try{
    const child=spawn(process.execPath,['scripts/verify-workspace.mjs','--workspace',stage.dataDir,
      '--profile','clean','--allow-configured','--json'],{stdio:['ignore',log.fd,'inherit']});
    assert.equal((await once(child,'close'))[0],0);
  }finally{await log.close();}
  const clean=JSON.parse(await readFile(cleanPath));
  assert.equal(clean.ok,true);
  assert.equal(clean.workspaceId,initial.workspace.id);
  report.zero={courses:0,materials:0,conversations:0,boards:0,workspaceId:initial.workspace.id};
  const created=[];
  const intro='我需要学习这四门课，请建课。'+[...expectedCounts.keys()].join('、');
  const welcome=await send('advisor',intro,[
    ...topics.map(({name},index)=>request=>{
      assert.ok(JSON.stringify(request.messages).includes(intro));
      if(index)created.push(receipt(request,'create_course'));
      return {tool:'create_course',input:{name}};
    }),
    request=>{
      created.push(receipt(request,'create_course'));
      return {text:'四门课已建立。'};
    },
  ]);
  const initialized=created.map(({course,teacher})=>({courseId:course.id,name:course.name,teacherId:teacher.id}));
  report.welcomeRun=welcome.id;
  for(const topic of topics){
    const {name,count,directory,manifest,total}=topic;
    const binding=initialized.find(course=>course.name===name);
    const question='请把当前目录原件归入'+name+'：'+directory;
    const destination=path.join(stage.app.store.getCourse(binding.courseId).workDir,path.basename(directory));
    await cp(directory,destination,{recursive:true});
    let returned;
    const run=await send('advisor',question,[request=>{
      assert.ok(JSON.stringify(request.messages).includes(question));
      return {tool:'register_course_materials',input:{courseId:binding.courseId,workPath:destination}};
    },request=>{
      returned=receipt(request,'register_course_materials');
      return {text:'这一科的目录已归档。'};
    }]);
    assert.equal(returned.uniqueDocuments,count,name);
    const course=stage.app.store.getCourse(binding.courseId);
    assert.deepEqual(course.materials.map(file=>file.sha256).sort(),documents(manifest.files));
    const stored=await collectionManifest(stage.app.store,course.id,returned.id);
    assert.deepEqual(inventory(stored.files),inventory(manifest.files));
    const audit=await verifyCollection(stage.app.store,course.id,returned.id);
    assert.deepEqual(audit.errors,[]);
    assert.equal(audit.verified,total);
    const large=[];
    for(const material of course.materials.filter(file=>file.size>50*1024**2)){
      const range=await stage.fetchApp(material.url,undefined,{range:'bytes=0-63'});
      assert.equal(range.status,206);
      assert.equal(range.headers.get('content-type'),'application/pdf');
      assert.equal(range.headers.get('content-range'),`bytes 0-63/${material.size}`);
      assert.equal(Buffer.from(await range.arrayBuffer()).subarray(0,5).toString(),'%PDF-');
      const params=new URLSearchParams({courseId:course.id,id:material.id,page:'1'});
      const page=await stage.fetchApp('/api/materials/page-image?'+params);
      assert.equal(page.status,200);
      const image=Buffer.from(await page.arrayBuffer());
      assert.equal(image.subarray(1,4).toString(),'PNG');
      large.push({id:material.id,size:material.size,sha256:material.sha256,page:1,pageImageSha256:digest(image)});
    }
    report.courses.push({name,courseId:course.id,teacherId:binding.teacherId,collectionId:returned.id,runId:run.id,
      documentCount:count,verifiedPaths:total,archivedManifestSha256:topic.manifestHash,large});
  }
  assert.equal(report.courses.flatMap(course=>course.large).length,4);
  const before=await advisorBinding();
  await stage.stop();
  await stage.start(options);
  assert.equal((await stage.api('/api/state')).workspace.id,report.zero.workspaceId);
  assert.deepEqual(await advisorBinding(),before);
  for(const [index,item] of report.courses.entries()){
    const course=stage.app.store.getCourse(item.courseId);
    assert.deepEqual(course.materials.map(file=>file.sha256).sort(),documents(topics[index].manifest.files));
    assert.equal(course.teacherId,item.teacherId);
    assert.equal(course.collections[0].id,item.collectionId);
    assert.deepEqual(inventory((await inspectCollection(topics[index].directory)).files),inventory(topics[index].manifest.files));
    assert.equal(digest(await readFile(topics[index].directory+'.json')),topics[index].manifestHash);
  }
  assert.deepEqual(await readFile(sourceState),stateBytes);
  report.restarted=true;
  report.sourceStateSha256=digest(stateBytes);
  report.ok=true;
}finally{
  await stage.close();
  console.log(JSON.stringify(report,null,2));
}
