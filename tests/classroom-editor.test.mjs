import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import fs,{readFile} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import {unzipSync} from 'fflate';
import {createApp} from '../server/app.mjs';
import {prepareClassroomManifest} from '../server/classroom-artifact.mjs';
import {portableFixture,portableRequest} from './fixtures/classroom-portable.mjs';
import {stageDraft} from './fixtures/classroom-native.mjs';
import {waitFor} from './fixtures/tutor-wire.mjs';

test('原生编辑的动作字段必须一致，未提交的变更不改变当前版本',async t=>{
  const f=await portableFixture(t);
  const room=await f.createRoom(),original=room.view().artifact;
  const manifest=(await f.request(original.artifactUrl)).value;
  const nativeDraft=stageDraft(manifest);
  const focus=nativeDraft.scenes[0].actions.find(action=>action.type==='spotlight');
  focus.params={type:'laser'};
  const result=await f.request(room.url+'/edit',{expectedVersion:original.version,
    expectedArtifactId:original.artifactId,nativeDraft});
  assert.equal(result.status,422);
  assert.equal(result.value.code,'CLASSROOM_EDIT_INVALID');
  assert.deepEqual(room.view().artifact,original);
});

test('已归档课程可回看，但不能再从课堂导入画面素材',async t=>{
  const f=await portableFixture(t);
  const room=await f.createRoom(),original=room.view().artifact;
  await f.store.setCourseArchived(f.course.id,true);
  const asset=await f.request(room.url+'/stage/assets',{
    action:'pptx',artifactId:original.artifactId,version:original.version,
  });
  assert.equal(asset.status,409,'归档的限制应先于动作处理');
  assert.equal((await f.request(original.artifactUrl)).status,200);
});

test('课程归档回执与状态摘要共用已提交的归档修订号',async t=>{
  const f=await portableFixture(t);
  const endpoint='/api/courses/'+encodeURIComponent(f.course.id)+'/archive';
  const read=async()=>{
    const response=await f.request('/api/state?summary=1');
    assert.equal(response.status,200);
    return response.value.courses.find(course=>course.id===f.course.id);
  };
  const state=({archived,archiveRevision})=>({archived,archiveRevision});
  assert.deepEqual(state(await read()),{archived:false,archiveRevision:0});
  const archived=await f.request(endpoint,{archived:true});
  assert.equal(archived.status,200);
  assert.deepEqual(state(archived.value),{archived:true,archiveRevision:1});
  assert.deepEqual(state(await read()),state(archived.value));
  const repeat=await f.request(endpoint,{archived:true});
  assert.deepEqual(state(repeat.value),state(archived.value),'同值重试不推进课程归档修订');
  const restored=await f.store.setCourseArchived(f.course.id,false,{operationId:randomUUID()});
  assert.deepEqual(state(restored),{archived:false,archiveRevision:2});
  assert.deepEqual(state(await read()),state(restored),'老师工具与 HTTP 路径共享已提交顺序');
  assert.deepEqual(state(f.store.getSnapshot().courses.find(course=>course.id===f.course.id)),state(restored));
});

test('课堂保存已同步临时状态但尚未提交时取消，不登记新版和回执',async t=>{
  const f=await portableFixture(t);
  const room=await f.createRoom(),original=room.view().artifact;
  const manifest=(await f.request(original.artifactUrl)).value;
  const nativeDraft=stageDraft(manifest);
  nativeDraft.scenes[0].title='最终提交前取消的标题';
  const directory=path.join(f.store.dataDir,f.course.directoryName,'classroom',room.room.id);
  const beforeDirectories=await fs.readdir(directory);
  const operationId=randomUUID();
  const input={expectedVersion:original.version,expectedArtifactId:original.artifactId,operationId,nativeDraft};
  const before=await readFile(f.store.stateFile);
  const controller=new AbortController(), open=fs.open;
  let reached=false;
  const hook=t.mock.method(fs,'open',async (file,...args)=>{
    const handle=await open(file,...args);
    if(!reached && typeof file==='string' && file.startsWith(f.store.stateFile+'.') && file.endsWith('.tmp')){
      const sync=handle.sync.bind(handle);
      handle.sync=async()=>{
        await sync();
        reached=true;
        controller.abort();
      };
    }
    return handle;
  });
  try{
    await assert.rejects(f.store.videoClassrooms.edit(f.course.id,room.room.id,input,{signal:controller.signal}),
      {name:'AbortError'});
  }finally{await f.store.flush();hook.mock.restore();}
  assert.ok(reached,'先同步临时状态，再断开保存');
  assert.deepEqual(await readFile(f.store.stateFile),before);
  assert.deepEqual(room.view().artifact,original);
  assert.equal(f.store.getSnapshot().operations['video:'+room.room.id+':edit:'+operationId],undefined);
  assert.deepEqual(await fs.readdir(directory),beforeDirectories,'取消时只清除本次未登记的归档');
  const retry=await f.request(room.url+'/edit',input);
  assert.equal(retry.status,200,JSON.stringify(retry.value));
  assert.equal(retry.value.classroom.version,original.version+1);
});

test('退出发生在课堂版本登记前后，重启只回收未登记的新归档',async parent=>{
  for(const committed of [false,true])await parent.test(committed?'登记后退出':'登记前退出',async t=>{
    const f=await portableFixture(t);
    const room=await f.createRoom(), original=room.view().artifact;
    const originalBytes=(await f.request(original.artifactUrl)).bytes;
    const nativeDraft=stageDraft((await f.request(original.artifactUrl)).value);
    nativeDraft.scenes[0].title='经进程重启验证的标题';
    const operationId=randomUUID();
    const input={expectedVersion:original.version,expectedArtifactId:original.artifactId,operationId,nativeDraft};
    const dataDir=f.store.dataDir;
    const archiveRoot=path.join(dataDir,f.course.directoryName,'classroom',room.room.id);
    assert.deepEqual(await fs.readdir(archiveRoot),[original.artifactId]);
    await f.app.close();

    const childCode=`
      import fs from 'node:fs/promises';
      import {createApp} from ${JSON.stringify(new URL('../server/app.mjs',import.meta.url).href)};
      import {portableRequest} from ${JSON.stringify(new URL('./fixtures/classroom-portable.mjs',import.meta.url).href)};
      const [dataDir,url,input,committed]=process.argv.slice(1);
      const app=await createApp({dataDir,mock:true});
      const rename=fs.rename;
      fs.rename=async (from,to)=>{
        if(to!==app.store.stateFile)return rename(from,to);
        if(committed==='true')await rename(from,to);
        console.log('EDIT_RENAME_BOUNDARY');
        await new Promise(()=>{});
      };
      setInterval(()=>{},1000);
      console.error(await portableRequest(app,url,JSON.parse(input)));
    `;
    const log=path.join(f.directory,'edit-crash.log');
    const file=await fs.open(log,'wx',0o600);
    const child=spawn(process.execPath,['--input-type=module','-e',childCode,dataDir,room.url+'/edit',JSON.stringify(input),String(committed)],
      {stdio:['ignore',file.fd,file.fd]});
    const closed=once(child,'close');
    void closed.catch(()=>{});
    await file.close();
    const stop=async()=>{
      if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
      return closed;
    };
    let promoted;
    try{
      await Promise.race([waitFor(async()=>(await fs.readFile(log,'utf8')).includes('EDIT_RENAME_BOUNDARY'),'版本登记边界'),
        closed.then(async()=>assert.fail('未到登记边界：'+await fs.readFile(log,'utf8')))]);
      const onDisk=JSON.parse(await fs.readFile(f.store.stateFile,'utf8'));
      const paths=await fs.readdir(archiveRoot);
      assert.equal(paths.length,2,'先提升归档目录，再登记状态');
      promoted=paths.find(id=>id!==original.artifactId);
      assert.ok(promoted);
      assert.equal(onDisk.videoClassrooms.rooms[room.room.id].artifact.artifactId,committed?promoted:original.artifactId);
      assert.equal(Boolean(onDisk.operations['video:'+room.room.id+':edit:'+operationId]),committed);
    }finally{assert.deepEqual(await stop(),[null,'SIGKILL']);}

    const next=await createApp({dataDir,mock:true});
    try{
      const view=()=>next.store.videoClassrooms.detail(f.course.id,room.room.id);
      assert.deepEqual((await fs.readdir(archiveRoot)).sort(),(committed?[original.artifactId,promoted]:[original.artifactId]).sort());
      assert.deepEqual((await portableRequest(next,original.artifactUrl)).bytes,originalBytes);
      const beforeRetry=view().classroom;
      assert.equal(beforeRetry.version,original.version+Number(committed));
      const replay=await portableRequest(next,room.url+'/edit',input);
      assert.equal(replay.status,200,JSON.stringify(replay.value));
      assert.equal(replay.value.classroom.artifactId,promoted);
      assert.equal(replay.value.classroom.version,original.version+1);
      if(committed)assert.deepEqual(replay.value.classroom,beforeRetry);
      assert.equal(view().room.versions.length,1);
      assert.deepEqual((await portableRequest(next,original.artifactUrl)).bytes,originalBytes);
    }finally{await next.close();}
  });
});

test('关停等待飞行中的保存清理完成，再释放学习空间',async t=>{
  const f=await portableFixture(t);
  const room=await f.createRoom(),original=room.view().artifact;
  const nativeDraft=stageDraft((await f.request(original.artifactUrl)).value);
  nativeDraft.scenes[0].title='关停前尚未登记的标题';
  const input={expectedVersion:original.version,expectedArtifactId:original.artifactId,operationId:randomUUID(),nativeDraft};
  const arrived=Promise.withResolvers(),resume=Promise.withResolvers(),open=fs.open;
  let reached=false;
  const hook=t.mock.method(fs,'open',async (file,...args)=>{
    const handle=await open(file,...args);
    if(!reached&&typeof file==='string'&&file.startsWith(f.store.stateFile+'.')&&file.endsWith('.tmp')){
      const sync=handle.sync.bind(handle);
      handle.sync=async()=>{
        await sync();reached=true;arrived.resolve();await resume.promise;
      };
    }
    return handle;
  });
  const pending=f.request(room.url+'/edit',input);
  let close;
  try{
    await Promise.race([arrived.promise,pending.then(result=>assert.fail('保存提前结束：'+JSON.stringify(result.value)))]);
    close=f.app.close();
    await assert.rejects(createApp({dataDir:f.store.dataDir,mock:true}),{code:'DATA_DIR_IN_USE'});
    assert.equal(room.view().artifact.version,original.version);
  }finally{resume.resolve();await close;hook.mock.restore();}
  assert.equal((await pending).status,409);
  const archiveRoot=path.join(f.store.dataDir,f.course.directoryName,'classroom',room.room.id);
  assert.deepEqual(await fs.readdir(archiveRoot),[original.artifactId],'关停返回时已经回滚，不靠下次启动清理');
  assert.equal(JSON.parse(await fs.readFile(f.store.stateFile,'utf8')).operations['video:'+room.room.id+':edit:'+input.operationId],undefined);
  const next=await createApp({dataDir:f.store.dataDir,mock:true});
  try{
    assert.equal(next.store.videoClassrooms.detail(f.course.id,room.room.id).classroom.artifactId,original.artifactId);
    assert.deepEqual(await fs.readdir(archiveRoot),[original.artifactId]);
    assert.equal((await portableRequest(next,room.url+'/edit',input)).value.classroom.version,original.version+1);
  }finally{await next.close();}
});

for(const stop of [false,true])test(stop?'关停拒绝仍在等待旧保存清理的同号重试':'未关停时同号重试会等待旧保存清理再完成一次保存',async t=>{
  const f=await portableFixture(t);
  const room=await f.createRoom(),original=room.view().artifact;
  const previous=await f.request(original.artifactUrl);
  const nativeDraft=stageDraft(previous.value);
  nativeDraft.scenes[0].title='关闭程序期间重试的讲稿版本';
  const operationId=randomUUID();
  const input={expectedVersion:original.version,expectedArtifactId:original.artifactId,operationId,nativeDraft};
  const video=f.store.videoClassrooms,oldWaiter=new AbortController();
  const begun=Promise.withResolvers(),release=Promise.withResolvers();
  let covers=0;
  const renderCover=async()=>{
    if(++covers===1){begun.resolve();await release.promise;}
  };
  const edit=signal=>video.edit(f.course.id,room.room.id,input,{signal,renderCover});
  const first=edit(oldWaiter.signal).then(value=>({value}),error=>({error}));
  let retry,closing,result;
  try{
    await Promise.race([begun.promise,first.then(value=>assert.fail('旧保存提前退出：'+JSON.stringify(value)))]);
    oldWaiter.abort();
    assert.equal((await first).error?.name,'AbortError');
    // It has arrived while the first attempt is cancelled but has not released its slot.
    retry=edit(new AbortController().signal).then(value=>({value}),error=>({error}));
    assert.equal(covers,1);
    if(stop){
      closing=f.app.close();
      await assert.rejects(createApp({dataDir:f.store.dataDir,mock:true}),{code:'DATA_DIR_IN_USE'});
      await assert.rejects(video.edit(f.course.id,room.room.id,{...input,operationId:randomUUID()},{renderCover}),
        error=>error.code==='VIDEO_CONFLICT' && error.message.includes('服务正在关闭'),'同一 Store 的首次迟到写入也应直接告知关停');
    }
    release.resolve();
    result=await retry;
  }finally{
    release.resolve();
    await Promise.allSettled([first,retry,closing]);
  }
  if(!stop){
    assert.equal(result.error,undefined,result.error?.message);
    assert.equal(result.value.classroom.version,original.version+1);
    assert.equal(room.view().artifact.artifactId,result.value.classroom.artifactId);
    assert.deepEqual(await edit(),result.value);
    assert.equal(covers,2,'取消的首次准备和成功的重试各准备一次，回执重放不再准备');
    return;
  }
  assert.equal(covers,1,'不在关停后重新准备课堂版本');
  assert.equal(result.error?.status,409);
  assert.equal(result.error?.code,'VIDEO_CONFLICT');
  const disk=JSON.parse(await fs.readFile(f.store.stateFile,'utf8'));
  assert.equal(disk.videoClassrooms.rooms[room.room.id].artifact.artifactId,original.artifactId);
  assert.equal(disk.operations['video:'+room.room.id+':edit:'+operationId],undefined);
  const reopened=await createApp({store:f.store,mock:true});
  try{
    const details=reopened.store.videoClassrooms.detail(f.course.id,room.room.id);
    assert.equal(details.classroom.artifactId,original.artifactId);
    assert.deepEqual(details.room.versions,[]);
    assert.equal(reopened.store.getSnapshot().operations['video:'+room.room.id+':edit:'+operationId],undefined);
    assert.deepEqual((await portableRequest(reopened,original.artifactUrl)).bytes,previous.bytes);
    const directory=path.join(reopened.store.dataDir,f.course.directoryName,'classroom',room.room.id);
    assert.deepEqual(await fs.readdir(directory),[original.artifactId]);
    await assert.rejects(edit(),{code:'VIDEO_CONFLICT'},'重开同一 Store 不会重启旧 App 的保存入口');
    assert.equal(covers,1);
    const saved=await portableRequest(reopened,room.url+'/edit',input);
    assert.equal(saved.status,200,JSON.stringify(saved.value));
    assert.equal(saved.value.classroom.version,original.version+1);
    const replay=await portableRequest(reopened,room.url+'/edit',input);
    assert.equal(replay.status,200);
    assert.deepEqual(replay.value.classroom,saved.value.classroom);
    assert.deepEqual((await fs.readdir(directory)).sort(),[original.artifactId,saved.value.classroom.artifactId].sort());
  }finally{await reopened.close();}
});

test('原生舞台存档保留画布与讲稿，编辑和导出读取同一版本',async t=>{
  const fixture=await portableFixture(t);
  const room=await fixture.createRoom({edit:manifest=>{
    for(const index of [2,3]){
      const scene=manifest.scenes[index];
      Object.assign(scene,{type:'quiz',content:structuredClone(manifest.scenes[1].content)});
      manifest.outlines[index].type='quiz';
    }
  }});
  const historical=room.view().artifact;
  const before=(await fixture.request(historical.artifactUrl)).value;
  const {scenes}=stageDraft(before);
  const canvas=scenes[0].content.canvas;
  scenes[0].content.schemaVersion=1;
  canvas.theme={...canvas.theme,themeColors:['#123456','#234567'],fontColor:'#445566'};
  const math='<p>观察 <span data-inline-math="y=2x"></span></p>';
  canvas.elements.find(element=>element.id==='title').content=math;
  scenes[0].actions.find(action=>action.id==='focus').elementId='title';
  scenes[0].actions.push({id:'pause-and-discuss',type:'discussion',topic:'比较读数',agentId:'peer'});
  const code=canvas.elements.find(element=>element.id==='code');
  code.lines=[{id:'line-keep',content:'print(2 * reading)'}];
  code.showLineNumbers=true;
  const originalQuiz=scenes[1].content.questions[0];
  scenes[1].content.questions[0]={id:originalQuiz.id,type:'short_answer',question:'读数如何得到？',
    answer:['读数等于输入乘以二。','也可写为 2x。'],commentPrompt:'说明换算步骤',points:0};
  scenes[1].content.questions[1].analysis='';
  const stage={agentIds:before.agents.map(agent=>agent.id),generatedAgentConfigs:before.agents.map(agent=>({
    ...agent,role:agent.role==='teacher'?'teacher':'student',
    ...(agent.id==='peer' && {name:'常驻同伴',persona:'从观察开始提问。'}),
  }))};
  const request=(summary,draft,draftStage)=>fixture.request(room.url+'/edit',{expectedVersion:summary.version,
    expectedArtifactId:summary.artifactId,nativeDraft:{scenes:draft,stage:draftStage}});
  const changedSpeech=structuredClone(scenes);
  changedSpeech[0].actions.find(action=>action.type==='speech').agentId='peer';
  assert.equal((await request(historical,changedSpeech)).status,422);
  const first=await request(historical,scenes,stage);
  assert.equal(first.status,200,JSON.stringify(first.value));
  const revision=first.value.classroom;
  const raw=await fixture.request(revision.artifactUrl);
  const native=raw.value;
  assert.equal(native.formatVersion,4);
  assert.equal(native.stage.id,room.room.id);
  assert.equal(native.scenes[0].content.schemaVersion,1);
  assert.equal(native.scenes[0].content.canvas.elements.find(element=>element.id==='title').content,
    '<p>观察 <span data-inline-math="y=2x">y=2x</span></p>');
  assert.equal(native.scenes[0].actions.find(action=>action.id==='focus').elementId,'title');
  assert.equal(native.scenes[0].actions.at(-1).topic,'比较读数');
  assert.equal(native.agents[1].name,'常驻同伴');
  assert.equal(native.agents[1].persona,'从观察开始提问。');
  assert.deepEqual(native.scenes.map(scene=>scene.order),[0,1,2,3]);
  assert.deepEqual(native.audio,before.audio);
  assert.equal(native.scenes[0].actions.find(action=>action.type==='speech').audioId,'wav-slide');
  assert.equal((await fixture.request(revision.artifactUrl+'&view=compat')).status,404);
  const secondDraft=structuredClone(native.scenes);
  for(const scene of secondDraft)for(const action of scene.actions)
    if(action.type==='speech')action.audioId=scene.id+'/'+action.id;
  secondDraft[0].title='第二次原生编辑';
  const second=await request(revision,secondDraft);
  assert.equal(second.status,200,JSON.stringify(second.value));
  const secondRevision=second.value.classroom;
  const secondRaw=(await fixture.request(secondRevision.artifactUrl)).value;
  assert.equal(secondRaw.scenes[0].title,'第二次原生编辑');
  assert.deepEqual(secondRaw.scenes[0].content,native.scenes[0].content);
  assert.deepEqual(secondRaw.scenes[1].content,native.scenes[1].content);
  const thirdDraft=stageDraft(secondRaw);
  thirdDraft.scenes[0].title='原生入口保存标题';
  const changed=await request(secondRevision,thirdDraft.scenes);
  assert.equal(changed.status,200,JSON.stringify(changed.value));
  const latest=changed.value.classroom;
  const after=(await fixture.request(latest.artifactUrl)).value;
  assert.equal(after.formatVersion,4);
  assert.equal(after.scenes[0].title,'原生入口保存标题');
  assert.deepEqual(after.scenes[0].content,secondRaw.scenes[0].content);
  assert.deepEqual(after.scenes[0].content.canvas.elements.find(element=>element.id==='code').lines,code.lines);
  assert.deepEqual(after.scenes[0].content.canvas.theme.themeColors,canvas.theme.themeColors);
  assert.deepEqual(after.scenes[1].content.questions[0],{...scenes[1].content.questions[0],hasAnswer:false});
  assert.deepEqual(after.audio,before.audio);
  assert.deepEqual((await fixture.request(historical.artifactUrl)).value,before);
  const exportUrl=latest.artifactUrl.replace('/classroom?','/classroom/export?');
  const zip=await fixture.request(exportUrl+'&format=zip');
  assert.equal(zip.status,200);
  const files=unzipSync(zip.bytes);
  assert.equal(createHash('sha256').update(files['classroom.json']).digest('hex'),latest.artifactId);
  for(const asset of Object.values(after.audio)){
    const previous=await fixture.request(historical.artifactUrl.replace('/classroom?','/classroom/'+asset.path+'?'));
    assert.deepEqual(Buffer.from(files[asset.path]),previous.bytes);
  }
  assert.equal((await fixture.request(exportUrl+'&format=pptx')).status,200);

  for(const edit of [
    {type:'updateSlideElement',sceneId:'scene-slide',elementId:'code',source:42},
    {type:'updateSlideElement',sceneId:'scene-slide',elementId:'plot',chart:{series:null}},
    {type:'updateQuizQuestion',sceneId:'scene-quiz',questionId:'q2',options:null},
  ])assert.equal((await fixture.request(room.url+'/edit',{expectedVersion:latest.version,expectedArtifactId:latest.artifactId,edits:[edit]})).status,422);
  const browser={katex:{renderToString:()=>''}};
  vm.runInNewContext(await readFile(new URL('../public/classroom-player/openmaic-content.js',import.meta.url),'utf8'),{window:browser});
  const captionDraft=structuredClone(after.scenes);
  captionDraft[0].content=browser.mentoryHydrateSceneContent(captionDraft[0].content);
  for(const scene of captionDraft)for(const action of scene.actions)
    if(action.type==='speech')action.audioId=scene.id+'/'+action.id;
  const captionElements=captionDraft[0].content.canvas.elements;
  captionElements.find(element=>element.id==='plot--caption').content='<p>第三次测量的说明</p>';
  captionElements.find(element=>element.id==='table').height+=10;
  const renamed=await request(latest,captionDraft);
  assert.equal(renamed.status,200,JSON.stringify(renamed.value));
  const saved=(await fixture.request(renamed.value.classroom.artifactUrl)).value;
  const savedElements=saved.scenes[0].content.canvas.elements;
  assert.equal(savedElements.find(element=>element.id==='plot').caption,undefined);
  assert.equal(savedElements.find(element=>element.id==='plot--caption').content,'<p>第三次测量的说明</p>');
  const resized=savedElements.find(element=>element.id==='table');
  assert.equal(resized.caption,'读数表');
  assert.equal(resized.height,after.scenes[0].content.canvas.elements.find(element=>element.id==='table').height+10);
});

test('原生表格的合并、样式和列宽随课件发布、编辑和导出保留',async t=>{
  const fixture=await portableFixture(t);
  const room=await fixture.createRoom({edit:manifest=>{
    const table=manifest.scenes[0].content.canvas.elements.find(element=>element.id==='table');
    Object.assign(table,{
      data:[[{id:'heading',colspan:2,rowspan:1,text:'<strong>带样式的表头</strong>',
        style:{bold:true,backcolor:'#683DBB',color:'#FFFFFF',align:'center',fontsize:'17px'},padding:'0 6px',
        vAlign:'middle',borders:{bottom:{width:2,color:'#1A2B3C',style:'solid'}}}],
      [{id:'column-a',colspan:1,rowspan:2,text:'3 &lt; 5'},{id:'column-b',colspan:1,rowspan:1,text:'&nbsp;'}],
      [{id:'column-c',colspan:1,rowspan:1,text:'最后一格'}]],
      colWidths:[.4,.6],cellMinHeight:16,rowHeights:[18,17,16],outline:{width:1,color:'#223344',style:'dashed'},
    });
    delete table.headers;
    delete table.rows;
  }});
  const original=room.view().artifact;
  const before=(await fixture.request(original.artifactUrl)).value;
  const canvas=before.scenes[0].content.canvas;
  const table=canvas.elements.find(element=>element.id==='table');
  assert.equal(table.data[1][1].text,'\u00a0');
  const safety={katex:{renderToString:()=>''}};
  vm.runInNewContext(await readFile(new URL('../public/classroom-player/openmaic-content.js',import.meta.url),'utf8'),{window:safety});
  const source=safety.mentoryHydrateSceneContent(before.scenes[0].content);
  assert.deepEqual(source.canvas.elements.find(element=>element.id==='table').data,table.data);
  const {scenes:edited}=stageDraft(before);
  // The Stage submits its native canvas. This edit touches the cell and keeps the archived WAV refs intact.
  edited[0].content.canvas.elements=source.canvas.elements.map(element=>element.id==='table'?
    {...element,data:[[{...element.data[0][0],text:'<strong>修订表头</strong>'}],...element.data.slice(1)]}:element);
  const response=await fixture.request(room.url+'/edit',{expectedVersion:1,expectedArtifactId:original.artifactId,
    operationId:randomUUID(),nativeDraft:{scenes:edited}});
  assert.equal(response.status,200,JSON.stringify(response.value));
  const after=(await fixture.request(response.value.classroom.artifactUrl)).value;
  const revised=after.scenes[0].content.canvas.elements.find(element=>element.id==='table');
  assert.deepEqual(revised,{...table,data:[[{...table.data[0][0],text:'<strong>修订表头</strong>'}],...table.data.slice(1)]});
  assert.deepEqual(after.audio,before.audio);
  assert.deepEqual((await fixture.request(original.artifactUrl)).value,before);
  const deck=await fixture.request(response.value.classroom.artifactUrl.replace('/classroom?','/classroom/export?')+'&format=pptx');
  const slide=Buffer.from(unzipSync(deck.bytes)['ppt/slides/slide1.xml']).toString();
  assert.match(slide,/修订表头/);
  assert.match(slide,/gridSpan="2"/);
  assert.match(slide,/rowSpan="2"/);
});

test('仅提交原生舞台草稿，保持版本停点且只在新归档移除未引用的音频',async t=>{
  const f=await portableFixture(t);
  const room=await f.createRoom();
  const original=room.view().artifact;
  const before=(await f.request(original.artifactUrl)).value;
  const playback={roomId:room.room.id,artifactId:original.artifactId,version:original.version,page:1,turn:0,time:1.25};
  assert.equal((await f.request(room.url+'/playback',playback)).status,200);
  const nativeDraft=stageDraft(before);
  nativeDraft.scenes.splice(2,1);
  nativeDraft.scenes.unshift(nativeDraft.scenes.pop());
  const request=(id,draft)=>f.request(room.url+'/edit',{expectedVersion:original.version,
    expectedArtifactId:original.artifactId,operationId:id,nativeDraft:draft});
  const unsafe=stageDraft(before);
  unsafe.scenes=[];
  assert.equal((await request(randomUUID(),unsafe)).status,422);
  const id=randomUUID();
  const response=await request(id,nativeDraft);
  assert.equal(response.status,200,JSON.stringify(response.value));
  assert.deepEqual((await request(id,nativeDraft)).value,response.value);
  const edited=response.value.classroom;
  assert.notEqual(edited.artifactId,original.artifactId);
  const after=(await f.request(edited.artifactUrl)).value;
  assert.deepEqual(after.scenes.map(scene=>scene.id),nativeDraft.scenes.map(scene=>scene.id));
  assert.equal(Object.keys(after.audio).length,3);
  assert.deepEqual((await f.request(original.artifactUrl)).value,before);
  assert.equal((await f.request(original.artifactUrl.replace('/classroom?','/classroom/audio/interactive.wav?'))).status,200);
  assert.equal((await f.request(edited.artifactUrl.replace('/classroom?','/classroom/audio/interactive.wav?'))).status,404);
});
