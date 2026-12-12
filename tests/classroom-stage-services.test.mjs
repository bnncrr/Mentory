import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {postProcessInteractiveHtml} from '@openmaic/generation';
import {validateWidgetDocument} from '../server/classroom-widget.mjs';
import {validateNativeClassroomActions,validateNativeClassroomContent} from '../server/classroom-artifact.mjs';
import {nativeManifest} from './fixtures/classroom-native.mjs';
import {localProjectRef} from '../server/classroom-project.mjs';
import {createClassroomProjectProgress} from '../server/classroom-project-progress.mjs';

const speech={id:'speech',type:'speech',text:'测试协议',agentId:'teacher',audioId:'audio'};
const agents=new Set(['teacher']);
const audio={audio:{}};

test('场景正文可超过旧元素、题目与选项数量，答案仍须指向现有选项',()=>{
  const shape=index=>({id:'element-'+index,type:'shape',left:index,top:200,width:12,height:12,
    rotate:0,path:'M 0 0 L 10 0 L 10 10 Z',viewBox:[10,10],fill:'#4455cc'});
  const slide={type:'slide',canvas:{id:'canvas',viewportSize:1000,viewportRatio:0.5625,elements:Array.from({length:161},(_,index)=>shape(index))}};
  assert.equal(validateNativeClassroomContent(slide).canvas.elements.length,161);
  const options=Array.from({length:9},(_,index)=>({value:'option-'+index,label:'候选 '+index}));
  const questions=Array.from({length:21},(_,index)=>({id:'prompt-'+index,question:'这题问什么？',type:'single',options,answer:['option-8']}));
  const quiz=validateNativeClassroomContent({type:'quiz',questions});
  assert.equal(quiz.questions.length,21);
  assert.equal(quiz.questions.at(-1).options.length,9);
  questions[0].answer=['missing'];
  assert.throws(()=>validateNativeClassroomContent({type:'quiz',questions}),/答案无效/);
});

test('项目学习进度可重启恢复，同一版本并发保存与旧版本隔离',async t=>{
  const dir=await fs.mkdtemp(path.join(tmpdir(),'mentory-pbl-progress-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const id='project',artifact='a'.repeat(64);
  const content=nativeManifest({courseId:'course',classroomId:'room'}).scenes.at(-1).content;
  const native=validateNativeClassroomContent(content);
  const classroom={courseId:'course',classroomId:'room',scenes:[{id,type:'pbl',content:native},
    {id:'installed',type:'pbl',content:{projectV3:localProjectRef}}]};
  const project=structuredClone(native.projectV2);
  const [milestone]=project.milestones,[task]=milestone.microtasks;
  const actor=project.roles[0].id;
  project.title='运行时不能替换归档标题';
  project.roles[0].name='运行时不能替换导师';
  project.uiPhase='workspace';
  task.title='运行时不能替换题目';
  task.status='in_progress';
  project.submissions=[{kind:'text',id:'submission',content:'学员作答',createdAt:project.updatedAt,
    milestoneId:milestone.id,microtaskId:task.id}];
  project.threads=[{agentId:actor,messages:[{id:'message',agentId:actor,roleType:'instructor',content:'导师反馈',ts:project.updatedAt,
    microtaskId:task.id}]}];
  const api=createClassroomProjectProgress(dir,'workspace');
  const save={sceneId:id,project,baseRevision:0,operationId:'0123456789ab'};
  const separate=structuredClone(save);
  separate.operationId='1123456789ab';
  separate.project.submissions[0].content='另一标签页的作答';
  const results=await Promise.allSettled([api(classroom,artifact,1,save),api(classroom,artifact,1,separate)]);
  assert.deepEqual(results[0].value,{revision:1});
  assert.equal(results[1].reason.code,'PBL_PROGRESS_CONFLICT');
  const restarted=createClassroomProjectProgress(dir,'workspace');
  assert.deepEqual(await restarted(classroom,artifact,1,save),{revision:1});
  const {states}=await restarted(classroom,artifact,1);
  const restored=states[id].project;
  assert.equal(restored.title,native.projectV2.title);
  assert.deepEqual(restored.roles,native.projectV2.roles);
  assert.equal(restored.milestones[0].microtasks[0].title,'核对两个输入');
  assert.equal(restored.milestones[0].microtasks[0].status,'in_progress');
  assert.deepEqual(restored.submissions,project.submissions);
  assert.deepEqual(restored.threads,project.threads);
  assert.deepEqual(await restarted(classroom,artifact,2),{states:{}});
  assert.deepEqual(await restarted({...classroom,classroomId:'another'},artifact,1),{states:{}});
  assert.deepEqual(await createClassroomProjectProgress(dir,'another')(classroom,artifact,1),{states:{}});
  const directory=path.join(dir,'classroom-projects','learner');
  const files=await fs.readdir(directory);
  assert.equal(files.length,1);
  const file=path.join(directory,files[0]);
  assert.equal((await fs.stat(file)).mode&0o777,0o600);
  assert.doesNotMatch(await fs.readFile(file,'utf8'),/观察员.*角色|验证倍增关系|核对两个输入|不能替换/);
  await assert.rejects(restarted(classroom,artifact,1,{...save,sceneId:'installed'}),{status:404});
  project.submissions[0].microtaskId='foreign-task';
  await assert.rejects(restarted(classroom,artifact,1,{...save,baseRevision:1}),{status:422});
});

test('已安装 PBL 版本能够发布，未知项目不能由课堂清单授权',()=>{
  assert.deepEqual(validateNativeClassroomContent({type:'pbl',projectV3:localProjectRef}),
    {type:'pbl',projectV3:localProjectRef});
  assert.throws(()=>validateNativeClassroomContent({type:'pbl',projectV3:{...localProjectRef,version:'9.0.0'}}),
    /未安装的 PBL 项目版本/);
  assert.deepEqual(validateNativeClassroomContent({type:'pbl',projectV3:localProjectRef}),{type:'pbl',projectV3:localProjectRef});
});

test('原生项目归档保留设计与资料，学生会话与提交不写入新版本',()=>{
  const stage=nativeManifest({courseId:'course',classroomId:'room'}).scenes.at(-1).content;
  const project=stage.projectV2,[milestone]=project.milestones,[task]=milestone.microtasks;
  milestone.documents=[{id:'sheet',docType:'starter_file',title:'观察表',content:'观察条件：'}];
  task.hints=['记录单位'];
  task.status='completed';
  project.uiPhase='workspace';
  project.submissions=[{content:'未发布的学生原答'}];
  project.threads=[{agentId:project.roles[0].id,messages:[{content:'临时讨论'}]}];
  const saved=validateNativeClassroomContent(stage);
  assert.equal(saved.projectV2.milestones[0].microtasks[0].id,'task-0');
  assert.equal(saved.projectV2.milestones[0].microtasks[0].status,'todo');
  assert.deepEqual(saved.projectV2.milestones[0].microtasks[0].hints,['记录单位']);
  assert.deepEqual(saved.projectV2.milestones[0].documents,milestone.documents);
  assert.deepEqual(saved.mentoryProject,stage.mentoryProject);
  assert.deepEqual(saved.projectV2.submissions,[]);
  assert.deepEqual(saved.projectV2.threads,[{agentId:'instructor',messages:[]}]);
  assert.doesNotMatch(JSON.stringify(saved),/未发布的学生原答|临时讨论/);
});

test('归档保留合法教学动作和绑定到实际元素的动画',()=>{
  const elements=[{id:'label',type:'text',left:50,top:75,width:450,height:60,rotate:0,content:'<p>布局协议</p>'}];
  const canvas={id:'canvas',viewportSize:1000,viewportRatio:.5625,elements,turningMode:'fade',
    animations:[{id:'intro',elId:'label',type:'in',effect:'fade',duration:250,trigger:'click'}]};
  const slide=validateNativeClassroomContent({type:'slide',canvas});
  assert.deepEqual(slide.canvas.animations,canvas.animations);
  assert.equal(slide.canvas.turningMode,'fade');
  assert.throws(()=>validateNativeClassroomContent({type:'slide',canvas:{...canvas,
    animations:[{...canvas.animations[0],elId:'missing'}]}}),/课堂动画/);

  const table={id:'table',type:'wb_draw_table',x:60,y:60,width:480,height:160,data:[['A','B'],['1','2']]};
  assert.deepEqual(validateNativeClassroomActions([table,speech],slide,agents,audio)[0],table);
  assert.throws(()=>validateNativeClassroomActions([{...table,data:[['A','B'],['1']]},speech],slide,agents,audio),/完整的行和列/);

  const widget={id:'set',type:'widget_setState',state:{angle:50}};
  assert.deepEqual(validateNativeClassroomActions([widget,speech],{type:'interactive'},agents,audio)[0],widget);
  assert.throws(()=>validateNativeClassroomActions([widget,speech],slide,agents,audio),/互动场景/);
  assert.throws(()=>validateNativeClassroomActions([{...widget,state:JSON.parse('{"__proto__":true}')},speech],
    {type:'interactive'},agents,audio),/有限的值/);
});
test('原生教具保留完整文档和 SVG，公式依赖由宿主处理',()=>{
  const input='<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><title>示例</title></head>'+
    '<body class="experiment"><p>\\(a=b\\)</p><svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"></circle></svg></body></html>';
  const html=validateWidgetDocument(postProcessInteractiveHtml(input),{fromSdk:true});
  assert.match(html,/lang="zh-CN".*data-mentory-widget-math="1"/);
  assert.match(html,/<body class="experiment">/);
  assert.match(html,/<circle/);
  assert.doesNotMatch(html,/data-openmaic-katex|<link|\bsrc=/);
  assert.equal(validateWidgetDocument(html),html);
  for(const prohibited of ['<script src="/assets/script.js"></script>',
    '<meta http-equiv="refresh" content="3">','<iframe title="子窗口"></iframe>','<template>隐藏内容</template>']){
    assert.throws(()=>validateWidgetDocument('<html><head></head><body>'+prohibited+'</body></html>'),{status:400});
  }
});

test('保持项目学习事件订阅时关停服务会结束 SSE 并释放学习空间',async t=>{
  const {portableFixture}=await import('./fixtures/classroom-portable.mjs');
  const f=await portableFixture(t);
  const room=await f.createRoom({edit:manifest=>{
    manifest.scenes.find(scene=>scene.type==='pbl').content={type:'pbl',projectV3:localProjectRef};
  }});
  const base=await f.app.listen();
  const {artifactId,version}=room.metadata;
  const project=input=>fetch(base+room.url+'/stage/project',{method:'POST',
    headers:{'content-type':'application/json','x-mentory-workspace':f.store.getWorkspace().id},
    body:JSON.stringify({artifactId,version,sceneId:'scene-pbl',...input}),signal:AbortSignal.timeout(5000)});
  const view=await (await project({method:'POST',endpoint:'study',payload:{action:'open'}})).json();
  assert.ok(view.id,JSON.stringify(view.error));
  const response=await project({method:'GET',endpoint:'events',params:{id:view.id}});
  const reader=response.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value),/^event: learning/);
  const ended=reader.read();
  await f.app.close();
  assert.equal((await ended).done,true);
  assert.equal(f.app.server.listening,false);
  const {acquireDataLock}=await import('../server/data-lock.mjs');
  const lock=await acquireDataLock(f.store.dataDir);
  await lock.close();
});
