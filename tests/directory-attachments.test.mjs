import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,readdir,rm,stat,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createApp} from '../server/app.mjs';
import {registerCourseMaterials} from '../server/materials.mjs';
import {directoryUploadType} from '../server/directory-attachments.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const frame=([relative,data])=>[JSON.stringify([relative,data===null?null:Buffer.byteLength(data)])+'\n',...(data===null?[]:[data])];
async function fixture(t,overrides={}){
  const root=await mkdtemp(path.join(tmpdir(),'mentory-directory-'));
  const dataDir=path.join(root,'workspace');
  const app=await createApp({port:0,previousPort:0,dataDir,keyFile:'',mock:true,...overrides});
  const base=await app.listen();
  t.after(async()=>{await app.close();await rm(root,{recursive:true,force:true});});
  async function api(route,body,status=200){
    const res=await fetch(base+route,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    const value=await res.json();
    assert.equal(res.status,status,JSON.stringify(value));
    return value;
  }
  async function create(name,size){
    const item={id:randomUUID(),name,size,sha256:null,directory:true};
    const batch=await api('/api/upload/batches',{id:randomUUID(),workspaceId:app.store.getWorkspace().id,
      teacherId:'advisor',courseId:null,attach:true,contact:'advisor',streaming:true,items:[item]},201);
    const url=base+'/api/upload?'+new URLSearchParams({batchId:batch.id,itemId:item.id,name});
    return {batch,upload:async(chunks,status=200)=>{
      const res=await fetch(url,{method:'POST',headers:{'content-type':directoryUploadType},body:new Blob(chunks)});
      const value=await res.json();
      assert.equal(res.status,status,JSON.stringify(value));
      return value;
    }};
  }
  return {app,api,create,base,dataDir,root};
}

test('目录附件一次提交并保留完整层级、同名条目和空目录',async t=>{
  const {app,api,base,create,dataDir}=await fixture(t);
  const extras=Array.from({length:1001},(_,index)=>['批量/'+index+'.txt','x']);
  const source=[['甲/同名.txt','甲'],['乙/同名.txt','乙'],['空子目录',null],
    ['甲/零字节.txt',''],...extras];
  const size=source.reduce((total,[,data])=>total+(data===null?0:Buffer.byteLength(data)),0);
  const {upload}=await create('课程目录.png',size);
  const body=[...source.flatMap(frame),'null\n'];
  const [receipt,retry]=await Promise.all([upload(body),upload(body)]);
  assert.deepEqual(retry,receipt);
  assert.equal(app.store.getAdvisorFiles().length,1);
  const record=app.store.getAdvisorMaterial(receipt.id);
  assert.equal(record.count,1004);
  assert.equal(record.directory,true);
  assert.equal(await readFile(path.join(record.path,'甲','同名.txt'),'utf8'),'甲');
  assert.equal(await readFile(path.join(record.path,'乙','同名.txt'),'utf8'),'乙');
  const listed=await api(receipt.url);
  assert.deepEqual(new Set(listed.entries.map(entry=>entry.name)),new Set(['甲','乙','空子目录','批量']));
  assert.deepEqual((await api(receipt.url+'&path='+encodeURIComponent('空子目录'))).entries,[]);
  const leaf=await fetch(base+receipt.url+'&path='+encodeURIComponent('乙/同名.txt'));
  assert.equal(await leaf.text(),'乙');
  assert.match(leaf.headers.get('content-disposition'),/^attachment/);
  await writeFile(path.join(record.path,'后来放入.txt'),'读取入口不能越过提交清单');
  await api(receipt.url+'&path='+encodeURIComponent('后来放入.txt'),undefined,404);
  const {course}=await app.store.createCourse({name:'核对原件'});
  await api('/api/materials/route',{materialId:record.id,courseId:course.id},409);
  assert.equal(app.store.getAdvisorMaterial(record.id).path,record.path);
  assert.ok((await readdir(dataDir)).every(name=>!name.startsWith('.upload-')));
});

test('目录附件拒绝路径穿越、链接条目与不完整树，接受空根',async t=>{
  const {app,api,create,root,dataDir}=await fixture(t);
  const invalid=await create('无效目录',1);
  for(const relative of ['../outside','甲/../../outside','/outside','C:/outside','甲\\outside','甲//outside']){
    await invalid.upload([...frame([relative,'x']),'null\n'],400);
  }
  await invalid.upload([JSON.stringify(['link',null,'symlink'])+'\n','null\n'],400);
  await invalid.upload([...frame(['file','x'])],409);
  await invalid.upload([...frame(['file','x']),...frame(['file','']),'null\n'],409);
  assert.deepEqual(app.store.getAdvisorFiles(),[]);
  await assert.rejects(stat(path.join(root,'outside')),{code:'ENOENT'});
  assert.ok((await readdir(dataDir)).every(name=>!name.startsWith('.upload-')));
  const empty=await create('空目录',0);
  const receipt=await empty.upload(['null\n']);
  const record=app.store.getAdvisorMaterial(receipt.id);
  assert.equal(record.count,0);
  assert.deepEqual((await api(receipt.url)).entries,[]);
  await symlink(root,path.join(record.path,'跳出'));
  await api(receipt.url+'&path='+encodeURIComponent('跳出'),undefined,404);
});

test('私教登记可修改目录，原件路径和 inode 不变，新旧快照分别可读',async t=>{
  const {app}=await fixture(t);
  const {course,teacher}=await app.store.createCourse({name:'登记目录'});
  const source=path.join(course.workDir,'学生笔记');
  await mkdir(source,{recursive:true});
  const original=path.join(source,'第一课.md');
  await writeFile(original,'从同一个课程路径继续。');
  const before=await stat(original);
  const result=await registerCourseMaterials(app.store,teacher,{workPath:'学生笔记'});
  assert.deepEqual([result.registered,result.skipped,result.failed],[1,0,0]);
  const [record]=app.store.getCourse(course.id).materials;
  assert.equal(await readFile(record.path,'utf8'),'从同一个课程路径继续。');
  assert.equal(record.sourcePath,original);
  assert.notEqual(record.path,original);
  const after=await stat(original);
  assert.equal(after.ino,before.ino);
  assert.equal(after.dev,before.dev);
  await writeFile(original,'课后修订。');
  await registerCourseMaterials(app.store,teacher,{workPath:'学生笔记'});
  const updated=app.store.getCourse(course.id);
  assert.equal(updated.materialHistory[0].id,record.id);
  assert.equal(await readFile(updated.materials[0].path,'utf8'),'课后修订。');
  assert.equal(await readFile(record.path,'utf8'),'从同一个课程路径继续。');
});

test('目录内的合法 POSIX 文件名可重启，单件同摘要的新路径不恢复另一件资料',async t=>{
  const {app}=await fixture(t);
  const {course,teacher}=await app.store.createCourse({name:'文件身份'});
  const dir=path.join(course.workDir,'notes');
  await mkdir(dir);
  const filename=process.platform==='win32'?'时间.zip':'10:30.zip';
  await writeFile(path.join(dir,filename),'目录中的文件');
  const register=workPath=>registerCourseMaterials(app.store,teacher,{workPath});
  await register('notes');
  const {directoryAction}=await import('../server/library-directory.mjs');
  await writeFile(path.join(dir,'a.txt'),'同文');
  await writeFile(path.join(dir,'b.txt'),'同文');
  const a=await register('notes/a.txt');
  await directoryAction(app.store,course.id,{action:'trashFile',id:a.id});
  const b=await register('notes/b.txt');
  assert.notEqual(a.id,b.id);
  assert.equal(b.registered,1);
  assert.equal((await register('notes/b.txt')).registered,0);
  await app.close();
  const restarted=await createApp({dataDir:app.store.dataDir,port:0,mock:true,keyFile:''});
  try{
    const active=restarted.store.getCourse(course.id).materials;
    assert.equal(await readFile(active.find(m=>m.name===filename).path,'utf8'),'目录中的文件');
    assert.ok(active.some(m=>m.id===b.id));
    assert.deepEqual(restarted.store.getMaterialTrash(course.id).map(m=>m.id),[a.id]);
  }finally{await restarted.close();}
});
