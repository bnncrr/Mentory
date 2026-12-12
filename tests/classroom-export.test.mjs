import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {readFile,unlink,writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import {crc32} from 'node:zlib';
import {unzipSync} from 'fflate';
import {PNG} from 'pngjs';
import PptxGenJS from 'pptxgenjs';
import {importClassroomPptx} from '../server/classroom-pptx.mjs';
import {parse} from 'parse5';
import {canRecordClassroomStage} from '../server/classroom-cover.mjs';
import {exportClassroomHtml,exportClassroomZip,exportClassroomPptx,exportClassroomMp4} from '../server/classroom-export.mjs';
import {localProjectRef} from '../server/classroom-project.mjs';
import {portableFixture} from './fixtures/classroom-portable.mjs';
import {stageDraft} from './fixtures/classroom-native.mjs';
import {kinds} from './fixtures/classroom-native.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const exportUrl=(artifact,format)=>artifact.artifactUrl.replace('/classroom?','/classroom/export?')+'&format='+format;

test('PPTX 导入保留 41 张尺寸正常的幻灯片和末页',async()=>{
  const deck=new PptxGenJS();
  for(let page=1; page<=41; page++)
    deck.addSlide().addText('第 '+page+' 页', {x:1,y:1,w:6,h:1,fontSize:28});
  const archive=await deck.write({outputType:'base64'});
  const result=await importClassroomPptx(archive,new AbortController().signal);
  assert.equal(result.slides.length,41);
  assert.ok(result.slides.at(-1).elements.some(element=>element.content?.includes('第 41 页')));
});

test('MP4 导出接受显式中断',async()=>{
  const signal=AbortSignal.abort(new Error('学生停止导出'));
  await assert.rejects(exportClassroomMp4(undefined,undefined,undefined,undefined,{signal}),/学生停止导出/);
});

test('原生 MP4 可录制普通项目简报，安装型项目和动态动作继续使用兼容路径',()=>{
  const scene={type:'pbl',content:{project:{title:'任务设计'}},actions:[{type:'speech'}]};
  assert.equal(canRecordClassroomStage({scenes:[scene]}),true);
  assert.equal(canRecordClassroomStage({scenes:[{...scene,content:{projectV2:{title:'任务设计'}}}]}),true);
  assert.equal(canRecordClassroomStage({scenes:[{...scene,content:{projectV3:localProjectRef}}]}),false);
  assert.equal(canRecordClassroomStage({scenes:[{...scene,actions:[...scene.actions,{type:'discussion'}]}]}),false);
});

test('原生 MP4 只录制有后续讲稿承接的四类交互教具动作',()=>{
  const cues=['widget_highlight','widget_setState','widget_annotation','widget_reveal'].map(type=>({type}));
  const speech={type:'speech'};
  const scene={type:'interactive',content:{widget:{}},actions:[...cues,speech]};
  assert.equal(canRecordClassroomStage({scenes:[scene]}),true);
  assert.equal(canRecordClassroomStage({scenes:[{...scene,type:'slide'}]}),false);
  assert.equal(canRecordClassroomStage({scenes:[{...scene,actions:[speech,...cues]}]}),false);
  assert.equal(canRecordClassroomStage({scenes:[{...scene,actions:[{type:'widget_unknown'},speech]}]}),false);
});

test('取消 MP4 等待编码子进程退出后释放导出锁',async t=>{
  const f=await portableFixture(t);
  const room=await f.createRoom({sample:true});
  const {metadata}=room;
  const pidFile=path.join(f.directory,'ffmpeg-pid');
  const ffmpeg=path.join(f.directory,'encoder.cjs');
  const startEncoder=()=>writeFile(ffmpeg,'#!'+process.execPath+'\n'+
    'require("node:fs").writeFileSync('+JSON.stringify(pidFile)+',String(process.pid));\n'+
    'setInterval(()=>{},1000);\n',{mode:0o700});
  const awaitEncoder=async()=>{
    for(let i=0;i<100;i++){
      const pid=Number(await readFile(pidFile,'utf8').catch(()=>''));
      if(pid)return pid;
      await delay(20);
    }
    assert.fail('编码子进程未启动');
  };
  await startEncoder();
  const previous=process.env.MENTORY_FFMPEG;
  process.env.MENTORY_FFMPEG=ffmpeg;
  t.after(()=>{
    if(previous===undefined)delete process.env.MENTORY_FFMPEG;
    else process.env.MENTORY_FFMPEG=previous;
  });
  const ctrl=new AbortController();
  const run=exportClassroomMp4(f.store.dataDir,room.owner(),metadata,undefined,{signal:ctrl.signal});
  const stopped=assert.rejects(run,error=>error===ctrl.signal.reason);
  try{
    const pid=await awaitEncoder();
    ctrl.abort(new Error('student stopped export'));
    await stopped;
    assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
    await writeFile(ffmpeg,'#!'+process.execPath+'\nprocess.exit(0);\n');
    await assert.rejects(exportClassroomMp4(f.store.dataDir,room.owner(),metadata),{code:'CLASSROOM_MP4_ENCODER'});
  }finally{
    ctrl.abort();
    await stopped;
  }
  await unlink(pidFile);
  await startEncoder();
  const download=f.request(exportUrl(room.view().artifact,'mp4'));
  try{
    const pid=await awaitEncoder();
    await f.app.close();
    assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
    assert.equal((await download).status,500);
  }finally{await f.app.close();}
});

function parseOffline(bytes,{native=false}={}) {
  const html=bytes.toString();
  const doc=parse(html), queue=[doc], scripts=[];
  while(queue.length) {
    const node=queue.pop();
    assert.notEqual(node.tagName,'link','离线页面不依赖外部样式');
    if(node.tagName==='script')scripts.push(node);
    queue.push(...(node.childNodes ?? []));
  }
  const dataId=native?'classroom-export-data':'classroom-data';
  const data=scripts.find(script=>script.attrs.some(attr=>attr.name==='id' && attr.value===dataId));
  assert.ok(data);
  const player=scripts.find(script=>script.attrs.some(attr=>attr.name==='id' && attr.value==='standalone-runtime'));
  assert.equal(Boolean(player),native);
  if(player)assert.doesNotThrow(()=>new vm.Script(JSON.parse(player.childNodes[0].value)));
  for(const script of scripts){
    assert.ok(!script.attrs.some(attr=>attr.name==='src'));
    if(script.attrs.some(attr=>attr.name==='type' && attr.value==='application/json'))continue;
    assert.ok(script.attrs.some(attr=>attr.name==='nonce'));
    const text=script.childNodes[0].value;
    assert.doesNotThrow(()=>new vm.Script(text));
  }
  return JSON.parse(data.childNodes[0].value);
}

function assertZipCrc(bytes,entries) {
  const end=bytes.length-22;
  assert.equal(bytes.readUInt32LE(end),0x06054b50);
  const count=bytes.readUInt16LE(end+10);
  assert.equal(count,Object.keys(entries).length);
  let at=bytes.readUInt32LE(end+16);
  for(let i=0;i<count;i++) {
    assert.equal(bytes.readUInt32LE(at),0x02014b50);
    const nameLength=bytes.readUInt16LE(at+28), extraLength=bytes.readUInt16LE(at+30), commentLength=bytes.readUInt16LE(at+32);
    const name=bytes.toString('utf8',at+46,at+46+nameLength);
    const local=bytes.readUInt32LE(at+42), expected=crc32(entries[name]);
    assert.equal(bytes.readUInt32LE(at+16),expected,name);
    assert.equal(bytes.readUInt32LE(local),0x04034b50);
    assert.equal(bytes.readUInt32LE(local+14),expected,name);
    at+=46+nameLength+extraLength+commentLength;
  }
}

test('当前独立 HTML、ZIP 和可编辑 PPTX 使用同一份已验归档',async t=>{
  const f=await portableFixture(t);
  const room=await f.createRoom({edit:manifest=>{
    manifest.scenes[3].content.projectV2.description='归档字面量 </script><b>仍是文本</b>';
    manifest.scenes[1].content.questions.push({id:'short',type:'short_answer',question:'请说明判断依据。',
      answer:['给出条件和推导。'],points:3});
  }});
  const lesson=room.owner(), dataDir=f.store.dataDir;
  const [html,zip,pptx]=await Promise.all([exportClassroomHtml,exportClassroomZip,exportClassroomPptx]
    .map(write=>write(dataDir,lesson,room.metadata)));
  const inline=parseOffline(html,{native:true});
  assert.deepEqual(inline.manifest.scenes.map(scene=>scene.type),kinds);
  assert.match(inline.manifest.scenes[3].content.projectV2.description,/<\/script>/);
  assert.ok(inline.manifest.scenes[1].content.questions.some(question=>question.id==='short' && question.points===3));
  for(const asset of Object.values(inline.manifest.audio)) {
    const uri=inline.audio[asset.path];
    assert.ok(uri.startsWith('data:audio/wav;base64,'));
    assert.equal(digest(Buffer.from(uri.split(',')[1],'base64')),asset.sha256);
  }
  assert.match(html.toString(),/media-src data:/);
  const zipped=unzipSync(zip);
  assert.deepEqual(Object.keys(zipped).sort(),['audio/interactive.wav','audio/pbl.wav','audio/quiz.wav','audio/slide.wav','classroom.json','index.html']);
  assertZipCrc(zip,zipped);
  assert.equal(digest(zipped['classroom.json']),room.metadata.artifactId);
  for(const asset of Object.values(inline.manifest.audio))assert.equal(digest(zipped[asset.path]),asset.sha256);
  assert.deepEqual(parseOffline(Buffer.from(zipped['index.html']),{native:true}),{manifest:inline.manifest});
  assert.match(Buffer.from(zipped['index.html']).toString(),/media-src file:/);

  assert.equal(pptx.subarray(0,2).toString(),'PK');
  const presentation=unzipSync(pptx);
  const slides=Object.keys(presentation).filter(name=>/^ppt\/slides\/slide\d+\.xml$/.test(name));
  assert.equal(slides.length,4);
  const slide=index=>Buffer.from(presentation['ppt/slides/slide'+index+'.xml']).toString();
  assert.match(slide(1),/print\(2 \* reading\)/);
  assert.match(slide(1),/<a:tbl>/);
  assert.match(slide(1),/<p:pic>/);
  assert.match(slide(2),/读数是输入的两倍/);
  assert.match(slide(3),/在 Mentory 中打开/);
  assert.match(slide(4),/设计试验/);
  assert.match(slide(4),/交互内容在 Mentory 中打开/);
});

test('离线导出保留普通项目、教具动作与已安装项目引用',async t=>{
  const f=await portableFixture(t);
  const ordinary=await f.createRoom({edit:manifest=>{
    const widget=manifest.scenes.find(scene=>scene.type==='interactive');
    widget.actions.unshift({id:'set-reading',type:'widget_setState',state:{value:3}});
  }});
  const installed=await f.createRoom({edit:manifest=>{
    const project=manifest.scenes.find(scene=>scene.type==='pbl');
    project.content={type:'pbl',projectV3:localProjectRef};
  }});
  const read=room=>exportClassroomHtml(f.store.dataDir,room.owner(),room.metadata);
  const candidate=parseOffline(await read(ordinary),{native:true});
  assert.equal(candidate.manifest.scenes[2].actions[0].type,'widget_setState');
  assert.deepEqual(candidate.manifest.scenes[3].content.projectV2,ordinary.prepared.manifest.scenes[3].content.projectV2);
  const compatibility=parseOffline(await read(installed));
  assert.deepEqual(compatibility.manifest.scenes[3].content.projectV3,localProjectRef);
});

test('导出接口限制当前版本、范围与 SHA，并返回正确下载头',async t=>{
  const f=await portableFixture(t);
  const room=await f.createRoom(), other=await f.createRoom();
  const first=room.view().artifact;
  const mime={html:'text/html; charset=utf-8',zip:'application/zip',pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation'};
  for(const [format,type] of Object.entries(mime)) {
    const result=await f.request(exportUrl(first,format));
    assert.equal(result.status,200,`${format}: ${result.status===200?"":result.bytes.toString()}`);
    assert.equal(result.headers.get('content-type'),type);
    assert.equal(result.headers.get('cache-control'),'no-store');
    assert.match(result.headers.get('content-disposition'),new RegExp('classroom-v1\\.'+format));
    assert.equal(Number(result.headers.get('content-length')),result.bytes.length);
    assert.equal(result.bytes.subarray(0,2).toString(),format==='html'?'<!':'PK');
  }
  assert.equal((await f.request(exportUrl(first,'zip').replace(room.room.id,other.room.id))).status,404);
  assert.equal((await f.request(exportUrl(first,'zip').replace('version=1','version=2'))).status,404);
  assert.equal((await f.request(exportUrl(first,'zip')+'&format=html')).status,400);
  const nativeDraft=stageDraft(room.prepared.manifest);
  nativeDraft.scenes[0].title='新标题';
  const changed=await f.request(room.url+'/edit',{expectedVersion:1,expectedArtifactId:first.artifactId,nativeDraft});
  assert.equal(changed.status,200);
  assert.equal((await f.request(exportUrl(first,'zip'))).status,409);
  assert.equal((await f.request(first.artifactUrl)).status,200);
  const current=room.view().artifact, currentDeck=await exportClassroomPptx(f.store.dataDir,room.owner(),room.view().artifact);
  assert.equal(currentDeck.subarray(0,2).toString(),'PK');
  const verifiedInputs=new Map(room.prepared.files);
  verifiedInputs.set('slide.wav',Buffer.from('bad'));
  await assert.rejects(exportClassroomHtml(f.store.dataDir,room.owner(),current,verifiedInputs),{status:404});
  const metadata=room.owner().artifact;
  await writeFile(path.join(f.course.workDir,metadata.audioDir,'slide.wav'),'bad');
  assert.equal((await f.request(exportUrl(current,'zip'))).status,404);
});

test('a stored cover stays attached to its artifact version and uses immutable caching',async t=>{
  const f=await portableFixture(t);
  const room=await f.createRoom();
  const png=PNG.sync.write({width:1,height:1,data:Buffer.from([40,80,100,255])});
  await room.seed(room.prepared,{cover:png});
  const {coverUrl}=room.view().artifact;
  const found=await f.request(coverUrl);
  assert.equal(found.status,200);
  assert.equal(found.headers.get('cache-control'),'private, max-age=31536000, immutable');
  assert.equal(found.headers.get('etag'),'"'+digest(png)+'"');
  assert.deepEqual(found.bytes,png);
  assert.equal((await f.request(coverUrl.replace(digest(png),'0'.repeat(64)))).status,404);
  const nativeDraft=stageDraft(room.prepared.manifest);
  nativeDraft.scenes[0].title='新课件版本';
  const edited=await f.store.videoClassrooms.edit(f.course.id,room.room.id,
    {expectedVersion:1,expectedArtifactId:room.view().artifact.artifactId,operationId:randomUUID(),nativeDraft});
  assert.equal(edited.classroom.version,2);
  assert.equal(edited.classroom.coverUrl,undefined);
  assert.deepEqual((await f.request(coverUrl)).bytes,png);
});

test('离线 HTML 和 ZIP 不交付丢失白板或内嵌视频的回放',async t=>{
  const f=await portableFixture(t);
  for(const video of [false,true]){
    const room=await f.createRoom({edit:manifest=>{
      const slide=manifest.scenes[0];
      if(!video){slide.actions.unshift({id:'open',type:'wb_open'});return;}
      const bytes=Buffer.alloc(36);
      for(const [i,type] of ['ftyp','moov','mdat'].entries()){
        bytes.writeUInt32BE(12,i*12);
        bytes.write(type,i*12+4);
      }
      slide.content.canvas.elements=slide.content.canvas.elements.filter(el=>el.id!=='path');
      slide.content.canvas.elements.push({type:'video',id:'movie',left:720,top:270,width:180,height:120,rotate:0,
        src:'data:video/mp4;base64,'+bytes.toString('base64')});
      slide.actions.unshift({id:'play',type:'play_video',elementId:'movie'});
    }});
    for(const render of [exportClassroomHtml,exportClassroomZip])
      await assert.rejects(render(f.store.dataDir,room.owner(),room.metadata),{code:'CLASSROOM_EXPORT_UNSUPPORTED',status:422});
  }
});
