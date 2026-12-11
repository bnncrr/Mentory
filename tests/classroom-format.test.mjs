import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import path from 'node:path';
import {Readable} from 'node:stream';
import test from 'node:test';
import {crc32} from 'node:zlib';
import {createApp} from '../server/app.mjs';
import {auditClassroomArtifact} from '../scripts/audit-classroom-health.mjs';
import {classroomPlaybackPosition,classroomSceneKinds,classroomSceneRequest,prepareClassroomArtifact,
  validateClassroomArtifact} from '../server/classroom-artifact.mjs';
import {stageRequest} from './fixtures/classroom-recovery.mjs';
import {kinds,nativeFixture,nativeManifest} from './fixtures/classroom-native.mjs';
import {waitFor} from './fixtures/tutor-wire.mjs';

const scope={courseId:'synthetic-course',classroomId:'synthetic-room'};
const strict={...scope,strict:true};
const content=(value,kind)=>value.scenes.find(scene=>scene.type===kind).content;
const picture=value=>content(value,'slide').canvas.elements.find(element=>element.type==='image');

function damagePng(src) {
  const bytes=Buffer.from(src.split(',')[1],'base64');
  for(let offset=8;offset<bytes.length;) {
    const length=bytes.readUInt32BE(offset), end=offset+8+length;
    if(bytes.toString('ascii',offset+4,offset+8)==='IDAT') {
      bytes.fill(0,offset+8,end);
      bytes.writeUInt32BE(crc32(bytes.subarray(offset+4,end)),end);
      break;
    }
    offset=end+4;
  }
  return 'data:image/png;base64,'+bytes.toString('base64');
}

test('当前归档保留四类教学场景、原生画布和可寻址 WAV',async t=>{
  const current=await nativeFixture(scope);
  t.after(current.cleanup);
  const prepared=await prepareClassroomArtifact(current.artifactFile,strict);
  assert.equal(prepared.manifest.formatVersion,4);
  assert.deepEqual(classroomSceneKinds(prepared.manifest),kinds);
  const slide=content(prepared.manifest,'slide');
  assert.deepEqual(slide.canvas.elements.map(element=>element.type),['text','code','table','chart','image','shape','latex']);
  assert.equal(slide.canvas.elements.find(item=>item.type==='shape').outline.style,'dashed');
  assert.equal(prepared.manifest.agents.at(-1).role,'guest');
  assert.equal(prepared.files.size,4);
  assert.equal(prepared.durationSeconds,12);
  for(const [page,kind] of kinds.entries()) {
    assert.deepEqual(classroomPlaybackPosition(prepared.manifest,{page,turn:0,time:1.25}),
      {page,turn:0,time:1.25,sceneId:'scene-'+kind,clipId:'narrate',completed:false});
  }
  for(const input of [{page:4,turn:0,time:0},{page:1,turn:1,time:0},{page:3,turn:0,time:3.1},
    {page:1,turn:0,time:2,sceneId:'scene-slide'}])
    assert.throws(()=>classroomPlaybackPosition(prepared.manifest,input),{status:422});
  const report=await auditClassroomArtifact(current.artifactFile);
  assert.deepEqual(report.sceneKinds,{slide:1,quiz:1,interactive:1,pbl:1});
  assert.equal(report.roles.guest,1);
  assert.equal(report.scenes[1].elements,undefined);
  assert.equal(report.ok,true);
});

test('当前归档校验拒绝越界、损坏图片、网络教具、无效答案和缺少发言',()=>{
  const mutations=[
    ['代码语言',v=>content(v,'slide').canvas.elements[1].language='ruby'],
    ['代码长度',v=>content(v,'slide').canvas.elements[1].lines[0].content='x'.repeat(8001)],
    ['表格列数',v=>content(v,'slide').canvas.elements[2].colWidths=Array(13).fill(1/13)],
    ['表格宽度',v=>content(v,'slide').canvas.elements[2].data[0].pop()],
    ['图表值数量',v=>content(v,'slide').canvas.elements[3].data.series[0].pop()],
    ['重复画布编号',v=>content(v,'slide').canvas.elements[2].id='code'],
    ['缺旋转',v=>delete picture(v).rotate],
    ['坏 base64',v=>picture(v).src='data:image/png;base64,%%%%'],
    ['破损文件',v=>picture(v).src='data:image/png;base64,'+Buffer.from('bad png').toString('base64')],
    ['压缩像素损坏',v=>picture(v).src=damagePng(picture(v).src)],
    ['错 MIME',v=>picture(v).src=picture(v).src.replace('image/png','image/webp')],
    ['外部图片',v=>picture(v).src='https://fixture.invalid/image.png'],
    ['SVG',v=>picture(v).src='data:image/svg+xml;base64,PHN2Zz4='],
    ['选项外答案',v=>content(v,'quiz').questions[0].answer=['missing']],
    ['单选多个答案',v=>content(v,'quiz').questions[0].answer=['a','b']],
    ['重复答案',v=>content(v,'quiz').questions[1].answer=['a','a']],
    ['重复题号',v=>content(v,'quiz').questions[1].id='q1'],
    ['重复选项号',v=>content(v,'quiz').questions[0].options[1].value='a'],
    ['越界清单',v=>content(v,'pbl').projectV2.milestones[0].microtasks=[]],
    ['外部资源',v=>content(v,'pbl').mentoryProject.resources[0].url='https://fixture.invalid/resource'],
    ['反斜线资源',v=>content(v,'pbl').mentoryProject.resources[0].url='/\\fixture.invalid/z'],
    ['乱序场景内容',v=>v.scenes[0].content=v.scenes[1].content],
    ['大纲类型错误',v=>v.outlines[1].type='pbl'],
    ['重复场景',v=>v.scenes[1].id=v.scenes[0].id],
    ['重复大纲',v=>v.outlines[1].id=v.outlines[0].id],
    ['重复发言编号',v=>v.scenes[1].actions.push(v.scenes[1].actions[0])],
    ['无发言',v=>v.scenes[0].actions.pop()],
    ['没有场景',v=>v.scenes=[]],
  ];
  const widgetMarkup=['<script type="text/javascript" src="/asset.js"></script>','<LINK rel="stylesheet">',
    '<iframe></iframe>','<meta http-equiv="refresh" content="0;url=/api/state">','<a href="&#47;&#47;fixture.invalid">link</a>'];
  const widgetCode=['fetch ("/data")','new XMLHttpRequest()','new WebSocket("path")','import ("/script.js")',
    'const url="//fixture.invalid";','const url="http://fixture.invalid";'];
  for(const html of widgetMarkup)mutations.push([html,v=>content(v,'interactive').html=html]);
  for(const js of widgetCode)mutations.push([js,v=>content(v,'interactive').html='<html><body><script>'+js+'</script></body></html>']);
  for(const [label,mutate] of mutations) {
    const value=nativeManifest(scope);
    mutate(value);
    assert.throws(()=>validateClassroomArtifact(value,strict),{status:400},label);
  }
  const value=nativeManifest(scope);
  assert.doesNotThrow(()=>validateClassroomArtifact(value,strict));
  for(const [type,base64] of [
    ['jpeg','/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAABAAEDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAAB//EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAGCP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/ADRTAu//2Q=='],
    ['webp','UklGRjQAAABXRUJQVlA4ICgAAACQAQCdASoBAAEAAgA0JaACdLoAA5gA/uxw3/ziX8kfoF6QdT79/wAA'],
  ]) {
    picture(value).src='data:image/'+type+';base64,'+base64;
    assert.doesNotThrow(()=>validateClassroomArtifact(value,strict),type);
  }
});

function paddedPng(src,length) {
  const bytes=Buffer.from(src.split(',')[1],'base64');
  const chunk=Buffer.alloc(12+length);
  chunk.writeUInt32BE(length,0);
  chunk.write('tEXt',4);
  chunk.write('fixture',8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4,-4)),chunk.length-4);
  return 'data:image/png;base64,'+Buffer.concat([bytes.subarray(0,-12),chunk,bytes.subarray(-12)]).toString('base64');
}

test('当前归档保留 12 MiB JSON、2 MiB 单图和 8 MiB 图片总量的独立上限',async t=>{
  const fixture=await nativeFixture(scope);
  t.after(fixture.cleanup);
  const write=value=>writeFile(fixture.artifactFile,JSON.stringify(value));
  const example=nativeManifest(scope);
  const src=picture(example).src;
  picture(example).src=paddedPng(src,2*1024*1024);
  assert.throws(()=>validateClassroomArtifact(example,strict),/图片/);
  const model=nativeManifest(scope);
  const item=picture(model);
  item.src=paddedPng(src,1700*1024);
  Object.assign(item,{width:90,height:85});
  const elements=content(model,'slide').canvas.elements;
  for(let index=0;index<3;index++)elements.push({...item,id:'image-'+index,left:630+100*index});
  await write(model);
  assert.ok((await prepareClassroomArtifact(fixture.artifactFile,strict)).bytes.length>4*1024*1024);
  elements.push({...item,id:'fifth-image',left:930,width:65});
  await write(model);
  await assert.rejects(prepareClassroomArtifact(fixture.artifactFile,strict),/图片总量/);
  await writeFile(fixture.artifactFile,' '.repeat(12*1024*1024)+JSON.stringify(example));
  await assert.rejects(prepareClassroomArtifact(fixture.artifactFile,strict),{status:400});

});

test('替身可以发布当前原生格式，播放器响应绑定一次性 nonce，停点仍按房间和版本写入',async t=>{
  const fixture=await nativeFixture(scope);
  const app=await createApp({dataDir:path.join(fixture.directory,'workspace'),mock:true,
    classroomProvider:input=>nativeFixture(input)});
  t.after(async()=>{await app.close();await fixture.cleanup();});
  async function playerResponse() {
    return new Promise(resolve=>{
      const headers={};
      const req=Object.assign(Readable.from([]),{url:'/classroom-player/stage.html',method:'GET',headers:{host:'127.0.0.1'}});
      app.server.emit('request',req,{setHeader(name,value){headers[name.toLowerCase()]=value;},
        writeHead(status){assert.equal(status,200);},end(bytes){resolve({headers,html:bytes.toString()});}});
    });
  }
  const player=await playerResponse(), other=await playerResponse();
  const nonce=player.html.match(/nonce="([^"]+)"/)[1];
  assert.ok(player.headers['content-security-policy'].includes("'nonce-"+nonce+"'"));
  assert.ok(player.headers['content-security-policy'].includes('frame-src about:'));
  assert.ok(player.headers['content-security-policy'].includes('img-src data:'));
  assert.notEqual(nonce,other.html.match(/nonce="([^"]+)"/)[1]);

  const {store}=app;
  const {course}=await store.createCourse({name:'替身课堂'});
  const run={id:randomUUID(),assistantMessageId:randomUUID(),teacherId:course.teacherId,userMessageId:randomUUID(),status:'running'};
  await store.saveTurnWithMessage(run,{id:run.userMessageId,role:'user',text:'准备讲解、练习、实验和项目'});
  const {classroomId}=await store.videoClassrooms.propose(run,
    {goal:'测量与验证',outline:['解释','练习','实验','项目'],sceneMix:kinds},undefined,null);
  await store.settlePrivateTurn(run,{id:run.assistantMessageId,role:'assistant',text:'请确认计划。'},
    {status:'complete'},new AbortController().signal);
  const endpoint='/api/courses/'+course.id+'/videos/'+classroomId;
  const detail=()=>store.videoClassrooms.detail(course.id,classroomId);
  const job=store.videoClassrooms.getJob(course.id,classroomId,detail().jobs[0].id);
  const action=name=>stageRequest(app,endpoint+'/jobs/'+job.id,{action:name,operationId:randomUUID()});
  assert.deepEqual(job.input.sceneMix,kinds);
  assert.equal((await action('confirm')).status,200);
  await waitFor(()=>{
    const state=detail().jobs[0];
    if(state.status==='failed')throw Error(state.failureCode+' '+state.failureMessage);
    return state.status==='published';
  },'课堂发布');
  const {classroom}=detail();
  assert.equal(classroom.formatVersion,4);
  assert.deepEqual(classroom.sceneKinds,kinds);
  assert.equal((await stageRequest(app,classroom.artifactUrl)).value.scenes[3].type,'pbl');
  const playback=endpoint+'/playback';
  const stop={roomId:job.classroomId,artifactId:classroom.artifactId,version:classroom.version,page:2,turn:0,time:1.5};
  assert.equal((await stageRequest(app,playback,stop)).value.playback.sceneId,'scene-interactive');
  assert.equal((await stageRequest(app,playback,{...stop,version:2})).status,409);
  assert.equal((await stageRequest(app,playback,{...stop,turn:2})).status,422);
});
