import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createStore} from '../server/store.mjs';
import {createApp} from '../server/app.mjs';
import {browseDirectory, directoryAction, directoryState} from '../server/library-directory.mjs';
import {archiveCollection} from '../server/source-collections.mjs';

async function fixture(t) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'mindalong-lift-'));
  const store=createStore({dataDir:path.join(root,'data')});
  const app=await createApp({store,dataDir:store.dataDir,port:0,mock:true});
  t.after(async()=>{await app.close();await fs.rm(root,{recursive:true,force:true});});
  const base=await app.listen();
  const {course,teacher}=await store.createCourse({name:'课程目录提层'});
  const action=input=>directoryAction(store,course.id,input);
  const tree=()=>directoryState(store.getCourse(course.id));
  const upload=(name,text,folder)=>store.uploadMaterial({courseId:course.id,name,folder,data:Buffer.from(text).toString('base64')});
  return {root,base,store,course,teacher,action,tree,upload};
}

test('提起导入目录保留内层、自定义位置与原消息引用，配图共用归档的布局',async t=>{
  const {root,base,store,course,teacher,action,tree,upload}=await fixture(t);
  const source=path.join(root,'原资料');
  await fs.mkdir(path.join(source,'周一','images'),{recursive:true});
  const picture=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k9x0AAAAASUVORK5CYII=','base64');
  const markdown='项目随笔\n\n![示意](images/fig.png)';
  await fs.writeFile(path.join(source,'周一','随笔.md'),markdown);
  await fs.writeFile(path.join(source,'周一','images','fig.png'),picture);
  await fs.writeFile(path.join(source,'课前.txt'),'先看这一行。');
  await fs.writeFile(path.join(source,'复习.txt'),'这一张学生想另放。');
  const archive=await archiveCollection(store,{courseId:course.id,directory:source});
  await action({action:'mkdir',path:'学生整理'});
  await action({action:'mkdir',path:'原资料/待补'});
  const custom=await upload('我的批注.md','自己写的批注','原资料/周一');
  const prior=await tree();
  const byName=name=>prior.entries.find(entry=>entry.name===name);
  const relocated=byName('复习.txt'),figure=byName('fig.png'),note=byName('随笔.md');
  await action({action:'moveFile',id:relocated.id,to:'学生整理'});
  await store.addMessage(teacher.id,{id:'earlier-question',role:'user',text:'图中这个点呢？',
    references:[{materialId:note.id,url:note.url,name:note.name},{materialId:figure.id,url:figure.url,name:figure.name}]});
  const savedMessage=store.getMessage(teacher.id,'earlier-question');

  const before=await tree();
  await action({action:'liftFolder',path:'原资料',expectedRevision:before.revision});
  const after=await tree();
  const byId=new Map(after.entries.map(f=>[f.id,f]));
  assert.equal(byId.size,before.entries.length);
  assert.deepEqual([...after.folders.keys()].sort(),['','周一','周一/images','学生整理','待补'].sort());
  assert.equal(byId.get(custom.id).path,'周一/我的批注.md');
  assert.equal(byId.get(relocated.id).path,'学生整理/复习.txt');
  assert.equal(byId.get(byName('课前.txt').id).path,'课前.txt');
  assert.equal(byId.get(note.id).path,'周一/随笔.md');
  assert.equal(byId.get(figure.id).path,'周一/images/fig.png');
  for(const row of before.entries){
    const updated=byId.get(row.id);
    assert.equal(updated.url,row.url);
    assert.deepEqual(updated.sourcePaths,row.sourcePaths);
    assert.deepEqual(updated.sourceUrls,row.sourceUrls);
  }
  const updated=store.getCourse(course.id);
  assert.equal(updated.collections.find(c=>c.id===archive.id).contentsOnly,true);
  assert.deepEqual(Object.keys(updated.assetEdits || {}),[]);
  assert.deepEqual(store.getMessage(teacher.id,'earlier-question'),savedMessage);
  const [noteReference,imageReference]=savedMessage.references;
  const documentUrl=new URL(noteReference.url,base);
  assert.equal(await (await fetch(documentUrl)).text(),markdown);
  assert.equal(new URL('images/fig.png',documentUrl).href,new URL(imageReference.url,base).href);
  assert.deepEqual(Buffer.from(await (await fetch(new URL(imageReference.url,base))).arrayBuffer()),picture);
  const search=await browseDirectory(store,course.id,{query:'原资料/周一/随笔.md'});
  assert.equal(search.files[0].path,'周一/随笔.md');
  const reopened=await browseDirectory(store,course.id,{path:'原资料/周一'});
  assert.equal(reopened.path,'周一');
  assert.deepEqual(reopened.files.map(f=>f.id).sort(),[note.id,custom.id].sort());
  const index=await fs.readFile(path.join(course.workDir,'INDEX.md'),'utf8');
  assert.match(index,/^## 周一$/m);
  assert.doesNotMatch(index,/^## 原资料(?:\/|$)/m);
});

test('普通文件夹向上提一层保留同级内容，同名文件或文件夹冲突整批回滚',async t=>{
  const {action,tree,upload}=await fixture(t);
  for(const folder of ['学期','学期/待整理','学期/待整理/例题'])await action({action:'mkdir',path:folder});
  const handout=await upload('题目.md','待提层的原件','学期/待整理');
  const sibling=await upload('题目.md','已有的另一份材料','学期');
  const exercise=await upload('一.txt','例题一','学期/待整理/例题');
  const lift={action:'liftFolder',path:'学期/待整理'};
  let before=await tree();
  await assert.rejects(action({...lift,expectedRevision:before.revision}),{status:409});
  assert.deepEqual(await tree(),before);
  await action({action:'renameFile',id:sibling.id,name:'已有题目.md'});
  await action({action:'mkdir',path:'学期/例题'});
  before=await tree();
  await assert.rejects(action({...lift,expectedRevision:before.revision}),{status:409});
  assert.deepEqual(await tree(),before);
  await action({action:'moveFolder',path:'学期/例题',to:'学期/此前例题'});
  await assert.rejects(action({...lift,expectedRevision:before.revision}),{status:409});
  const [a,b]=await Promise.allSettled([action(lift),action(lift)]);
  assert.deepEqual([a.status,b.status].sort(),['fulfilled','rejected']);
  const after=await tree();
  assert.deepEqual([...after.folders.keys()].sort(),['','学期','学期/例题','学期/此前例题'].sort());
  const paths=new Map(after.entries.map(row=>[row.id,row.path]));
  assert.equal(paths.get(exercise.id),'学期/例题/一.txt');
  assert.equal(paths.get(handout.id),'学期/题目.md');
  assert.equal(paths.get(sibling.id),'学期/已有题目.md');
});
