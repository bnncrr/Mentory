import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,realpath,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {classroomSummary,currentClassroomArchiveMetadata,prepareClassroomManifest,readClassroomArtifact,
  saveClassroomArtifact,verifyPreparedClassroomArtifact} from '../server/classroom-artifact.mjs';
import {createClassroomProjects,localProjectRef} from '../server/classroom-project.mjs';
import {syntheticWave,nativeManifest} from './fixtures/classroom-native.mjs';

const identity=({artifactId,version})=>new URLSearchParams({artifactId,version});

test('独立视频按课程与自身编号归档，多版本读取和 WAV 校验无需课时',async t=>{
  const dataDir=await mkdtemp(path.join(await realpath(tmpdir()),'mentory-independent-video-'));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const courseId='观察样本-01', classroomId='video-primary';
  const courseDirectoryName='观测课程';
  const video={id:classroomId,kind:'video',courseId,courseDirectoryName,teacherId:'tutor-1',versions:[]};
  await mkdir(path.join(dataDir,courseDirectoryName),{recursive:true});
  const scope={courseId,classroomId,strict:true};
  const manifest=nativeManifest({courseId,classroomId});
  const wave=syntheticWave();
  await assert.rejects(prepareClassroomManifest({...manifest,lessonId:'unrelated'},scope,()=>wave),{status:400});
  const prepared=await prepareClassroomManifest(manifest,scope,()=>wave);
  assert.equal('lessonId' in prepared.manifest,false);
  const first=await saveClassroomArtifact(dataDir,video,prepared);
  assert.equal('lessonId' in first,false);
  assert.equal(first.artifactPath,'classroom/'+classroomId+'/'+first.artifactId+'/classroom.json');
  await verifyPreparedClassroomArtifact(dataDir,video,first);
  video.artifact=first;
  const publishedBytes=await readFile(path.join(dataDir,courseDirectoryName,first.artifactPath));
  assert.deepEqual(publishedBytes,prepared.bytes);
  const second=await saveClassroomArtifact(dataDir,video,
    await prepareClassroomManifest({...manifest,title:'第二版视频',stage:{...manifest.stage,name:'第二版视频'}},scope,()=>wave));
  assert.equal(second.version,2);
  assert.notEqual(second.artifactPath,first.artifactPath);
  video.versions.push(first);
  video.artifact=second;

  const summary=classroomSummary(video);
  const url=new URL(summary.artifactUrl,'http://127.0.0.1');
  assert.equal(decodeURIComponent(url.pathname),'/api/courses/'+courseId+'/videos/'+classroomId+'/classroom');
  assert.equal(url.searchParams.get('artifactId'),second.artifactId);
  assert.equal(currentClassroomArchiveMetadata(video,identity(second)),second);
  assert.throws(()=>currentClassroomArchiveMetadata(video,identity(first)),{status:409});
  assert.deepEqual(await readClassroomArtifact(dataDir,video,identity(first)),prepared.manifest);
  assert.deepEqual(await readClassroomArtifact(dataDir,video,identity(first),'slide.wav'),wave);
  assert.deepEqual(await readFile(path.join(dataDir,courseDirectoryName,first.artifactPath)),publishedBytes);
  await assert.rejects(readClassroomArtifact(dataDir,video,identity(first),undefined,'another-video'),{status:404});
  await assert.rejects(readClassroomArtifact(dataDir,video,identity({...first,version:second.version})),{status:404});


});

test('独立视频的项目状态随归档版本隔离',async t=>{
  const dataDir=await mkdtemp(path.join(await realpath(tmpdir()),'mentory-independent-project-'));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const handle=createClassroomProjects(dataDir);
  const classroom={courseId:'观察样本-01',classroomId:'video-primary',formatVersion:4,
    scenes:[{id:'project',content:{projectV3:localProjectRef}}]};
  const input={sceneId:'project',endpoint:'study',artifactId:'1'.repeat(64),version:1};
  const signal=new AbortController().signal;
  const view=await handle({classroom,input:{...input,method:'POST',payload:{action:'open'}},signal});
  const query={...input,method:'GET',params:{project:'1'}};
  const same=await handle({classroom,input:query,signal});
  assert.equal(same.studyId,view.id);
  const newer={...query,artifactId:'2'.repeat(64),version:2};
  const latest=await handle({classroom,input:newer,signal});
  assert.equal(latest.started,false);
  const opened=await handle({classroom,input:{...newer,method:'POST',payload:{action:'open'}},signal});
  assert.notEqual(opened.id,view.id);
  assert.equal((await handle({classroom,input:query,signal})).studyId,view.id);
  const whole='查看资料里的上下文。'.repeat(420)+'最末尾的问题。';
  assert.ok(whole.length>4000);
  let received;
  const command=(active,type,text)=>handle({classroom,signal,
    tutor:async request=>{received=request.text;return '收到这条问题。';},
    input:{...input,method:'POST',payload:{studyId:active.id,command:{id:randomUUID(),type,revision:active.revision,text}}}});
  const {view:discussion}=await command(view,'begin');
  const {view:later}=await command(discussion,'chat',whole);
  assert.equal(received,whole);
  assert.ok(later.messages.some(message=>message.text===whole));
  await assert.rejects(command(later,'chat','字'.repeat(64_001)),{code:'PBL_CHAT_TEXT_INVALID'});

});

test('项目操作超过旧窗口后仍可在重启后重放已持久化回执',async t=>{
  const dataDir=await mkdtemp(path.join(await realpath(tmpdir()),'mentory-project-replay-'));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const classroom={courseId:'course',classroomId:'long-project',formatVersion:4,
    scenes:[{id:'project',content:{projectV3:localProjectRef}}]};
  const input={sceneId:'project',endpoint:'study',artifactId:'9'.repeat(64),version:1,method:'POST'};
  const signal=new AbortController().signal;
  let handle=createClassroomProjects(dataDir);
  const request=payload=>handle({classroom,input:{...input,payload},signal});
  let view=await request({action:'open'});
  const first={id:randomUUID(),type:'prepare',revision:view.revision};
  const command=value=>request({studyId:view.id,command:value});
  ({view}=await command(first));
  for(let index=0;index<51;index++)
    ({view}=await command({id:randomUUID(),type:'prepare',revision:view.revision}));
  handle=createClassroomProjects(dataDir);
  assert.equal((await command(first)).view.revision,view.revision);
  await assert.rejects(command({...first,type:'begin'}),{code:'PBL_COMMAND_CONFLICT'});
  await assert.rejects(command({...first,id:randomUUID()}),{code:'PROGRESS_CHANGED'});
});
