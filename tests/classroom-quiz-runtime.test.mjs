import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {createClassroomQuizRuntime} from '../server/classroom-quiz-runtime.mjs';

test('native quiz runtime scopes versions and commits scores with the attempt tail',async t=>{
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),'mentory-quiz-runtime-'));
  t.after(()=>fs.rm(dataDir,{recursive:true,force:true}));
  const classroom={courseId:'course',classroomId:'room',scenes:[{
    id:'quiz',type:'quiz',content:{questions:[{id:'q',type:'single',options:[{value:'a'},{value:'b'}],points:2}]},
  },{
    id:'second-quiz',type:'quiz',content:{questions:[{id:'q',type:'single',options:[{value:'a'},{value:'b'}]}]},
  }]};
  const artifactId='a'.repeat(64), stageId='room';
  let runtime=createClassroomQuizRuntime(dataDir,'student');
  const request=(method,route,payload,version=1)=>runtime(classroom,{artifactId,version,method,route,payload},stageId);
  const {body:{learnerKey}}=await request('GET','/learner-key');
  const {body:{learnerKey:otherKey}}=await request('GET','/learner-key',undefined,2);
  assert.notEqual(learnerKey,otherKey);
  const id='quiz-attempt:'+stageId+':quiz:'+learnerKey;
  const sessions='/runtime/sessions';
  const endpoint=sessions+'/'+encodeURIComponent(id);
  const timestamp='2026-11-30T10:30:00.000Z';
  const init={id,stageId,learnerKey,kind:'quizAttempt',status:'active',createdAt:timestamp,updatedAt:timestamp};
  assert.equal((await request('GET',endpoint)).body.error.code,'SESSION_NOT_FOUND');
  assert.equal((await request('POST',sessions,{...init,id:id.replace(':quiz:',':other:')})).status,422);
  assert.equal((await request('POST',sessions,init,2)).status,422);
  assert.equal((await request('POST',sessions,init)).status,201);
  assert.equal((await request('POST',sessions,init)).body.error.code,'SESSION_ALREADY_EXISTS');

  const append=(n,phase,answers,expectedLastSeq,results)=>request('POST',endpoint+'/records',{
    id:'record-'+n,sessionId:id,sceneId:'quiz',createdAt:timestamp,expectedLastSeq,
    payload:{payloadVersion:1,phase,answers,...(results && {results})},
    ...(results && {sessionTransition:{status:'completed',updatedAt:timestamp}}),
  });
  assert.equal((await append(0,'draft',{q:'foreign'},null)).status,422);
  assert.equal((await append(1,'draft',{q:'a'},null)).body.seq,0);
  const concurrent=await Promise.all([append(2,'submitted',{q:'a'},0),append(3,'submitted',{q:'b'},0)]);
  assert.deepEqual(concurrent.map(response=>response.status),[201,409]);
  assert.deepEqual(concurrent[1].body.error,{code:'RUNTIME_APPEND_CONFLICT',message:'测验进度已更新。',
    details:{sessionId:id,expectedLastSeq:0,actualLastSeq:1}});
  assert.equal((await append(4,'reviewed',{q:'a'},1,[{questionId:'q',earned:3,correct:true,status:'correct'}])).status,422);
  const reviewed=await append(5,'reviewed',{q:'a'},1,[{questionId:'q',earned:2,correct:true,status:'correct'}]);
  assert.equal(reviewed.status,201);
  assert.equal(reviewed.body.seq,2);
  assert.equal((await append(6,'draft',{q:'b'},2)).body.error.code,'SESSION_INACTIVE');
  assert.equal((await request('DELETE',endpoint)).status,422);

  runtime=createClassroomQuizRuntime(dataDir,'student');
  assert.equal((await request('GET',endpoint)).body.status,'completed');
  const saved=(await request('GET',endpoint+'/records?sceneId=quiz')).body;
  assert.deepEqual(saved.map(item=>item.payload.phase),['draft','submitted','reviewed']);
  assert.deepEqual(saved[1].payload.answers,{q:'a'});
  assert.deepEqual((await request('GET',endpoint+'/records?sceneId=second-quiz')).body,[]);
  assert.deepEqual((await request('GET','/runtime/stages/room/learners/'+otherKey+'/sessions',undefined,2)).body,[]);
  const directory=path.join(dataDir,'classroom-quizzes','learner');
  const [files,mode]=await Promise.all([fs.readdir(directory),fs.stat(directory)]);
  assert.equal(mode.mode&0o777,0o700);
  assert.equal((await fs.stat(path.join(directory,files[0]))).mode&0o777,0o600);
});
