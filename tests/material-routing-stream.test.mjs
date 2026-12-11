import assert from 'node:assert/strict';
import { createReadStream, promises as fs } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createApp } from '../server/app.mjs';
import { collectionCatalog } from '../server/source-collections.mjs';

async function digest(stream) {
  const hash=createHash('sha256');
  for await(const chunk of stream)hash.update(chunk);
  return hash.digest('hex');
}

async function fixture(t) {
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'mentory-stream-route-'));
  const app=await createApp({dataDir,port:0,previousPort:0,keyFile:'',mock:true});
  t.after(async()=>{await app.close(); await fs.rm(dataDir,{recursive:true,force:true});});
  const base=await app.listen();
  const {course}=await app.store.createCourse({name:'归课测试资料'});
  async function post(route,input,status=200) {
    const response=await fetch(base+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)});
    const result=await response.json();
    assert.equal(response.status,status,result.error);
    return result;
  }
  async function upload(name,size,sha256,body) {
    const itemId=randomUUID();
    const batch=await post('/api/upload/batches',{id:randomUUID(),streaming:true,workspaceId:app.store.getWorkspace().id,
      courseId:null,teacherId:'advisor',attach:false,
      items:[{id:itemId,name,size,sha256}]},201);
    const response=await fetch(base+'/api/upload?'+new URLSearchParams({batchId:batch.id,itemId,name}),{
      method:'POST',headers:{'content-type':'application/octet-stream','content-length':size},duplex:'half',body,
    });
    const result=await response.json();
    assert.equal(response.status,200,result.error);
    return result;
  }
  async function routeAndDownload(receipt,sha256) {
    const args={courseId:course.id,materialId:receipt.id};
    const results=await Promise.all([post('/api/materials/route',args),post('/api/materials/route',args)]);
    assert.deepEqual(results.map(result=>result.duplicate).sort(),[false,true]);
    assert.equal(results[0].id,results[1].id);
    assert.equal(app.store.getCourse(course.id).materials.filter(file=>file.sha256===sha256).length,1);
    assert.equal(app.store.getAdvisorMaterial(receipt.id),undefined);
    assert.equal(app.store.findUploadedOriginal(receipt.id).locationCourseId,course.id);
    const download=await fetch(base+results[0].url);
    assert.equal(download.status,200);
    assert.equal(await digest(download.body),sha256);
    return results[0];
  }
  return {app,course,post,upload,routeAndDownload,base};
}

test('64 MiB 收件流式归课、并发去重、取消以及递归扫描', {timeout:90_000}, async t=>{
  const {app,course,upload,routeAndDownload}=await fixture(t);
  const chunk=Buffer.alloc(1024**2,0x61);
  async function* chunks(){for(let i=0;i<64;i++)yield chunk;}
  const size=64*1024**2, sha256=await digest(chunks());
  const receipt=await upload('64MiB.txt',size,sha256,Readable.from(chunks()));
  const archived=await routeAndDownload(receipt,sha256);
  assert.equal(archived.textPath,null);
  assert.equal((await fs.readdir(path.join(course.workDir,'originals'))).length,1);
  const policy=new AbortController();
  const second=await upload('cancel.txt',size,await digest((async function*(){yield Buffer.alloc(size,0x62);})()),Readable.from((async function*(){
    const next=Buffer.alloc(chunk.length,0x62);
    for(let i=0;i<64;i++)yield next;
  })()));
  const routing=app.store.routeMaterial({courseId:course.id,materialId:second.id},{signal:policy.signal});
  const rejected=assert.rejects(routing,{name:'AbortError'});
  policy.abort();
  await rejected;
  assert.ok(!(await fs.readdir(course.workDir)).some(name=>name.startsWith('.upload-')));
  assert.equal(app.store.getCourse(course.id).materials.length,1);
  assert.equal(app.store.getAdvisorMaterial(second.id).sha256,second.sha256);
  const tree=path.join(course.workDir,'originals','章节','第一节');
  await fs.mkdir(path.join(tree,'配图'),{recursive:true});
  await fs.writeFile(path.join(tree,'讲义.md'),'![插图](配图/例.png)');
  await fs.writeFile(path.join(tree,'配图','例.png'),'图源字节');
  const scanned=await app.store.scanMaterials({courseId:course.id});
  assert.equal(scanned.imported,1);
  const collection=app.store.getCourse(course.id).collections[0];
  const catalog=await collectionCatalog(app.store,course.id,collection.id);
  assert.deepEqual(catalog.files.map(file=>[file.relative,file.asset]),[['第一节/讲义.md',false],['第一节/配图/例.png',true]]);
  assert.equal((await app.store.scanMaterials({courseId:course.id})).imported,0);
});

test('真实概率课程 ZIP 收件、归课、下载摘要', {
  skip:!process.env.MENTORY_ROUTING_ZIP,timeout:120_000,
},async t=>{
  const {upload,post,app,course,base}=await fixture(t);
  const source=process.env.MENTORY_ROUTING_ZIP;
  const {size,mtimeMs}=await fs.stat(source);
  assert.ok(size>500*1024**2);
  const sha256=await digest(createReadStream(source));
  const receipt=await upload(path.basename(source),size,sha256,createReadStream(source));
  const args={courseId:course.id,materialId:receipt.id};
  const results=await Promise.all([post('/api/materials/route',args),post('/api/materials/route',args)]);
  assert.deepEqual(results.map(original=>original.registered).sort(),[0,1]);
  for(const original of results){
    assert.equal(original.id,receipt.id);
    assert.notEqual(original.url,receipt.url);
    assert.deepEqual([original.skipped,original.failed],[0,0]);
    assert.equal(original.size,size);
  }
  assert.deepEqual(app.store.getCourse(course.id).materials.map(file=>file.id),[receipt.id]);
  assert.equal(app.store.getAdvisorMaterial(receipt.id),undefined);
  const movedOriginal=app.store.findUploadedOriginal(receipt.id);
  const download=await fetch(base+movedOriginal.url);
  assert.equal(download.status,200);
  assert.equal(await digest(download.body),sha256);
  assert.equal(movedOriginal.path,path.join(course.workDir,'originals',sha256+'-'+path.basename(source)));
  await assert.rejects(fs.stat(path.join(app.store.dataDir,'headteacher','originals',path.basename(movedOriginal.path))),{code:'ENOENT'});
  assert.equal((await fs.stat(source)).mtimeMs,mtimeMs);
  assert.equal(await digest(createReadStream(source)),sha256);
  t.diagnostic(JSON.stringify({size,sha256,downloadDigest:sha256,concurrentCopies:1}));
});

test('两个旧路径入口停用，给旧环境变量赋值也无法恢复',async t=>{
  const keys=['MENTORY_IMPORT_ROOTS','MINDALONG_IMPORT_ROOTS'];
  const previous=keys.map(key=>process.env[key]);
  t.after(()=>keys.forEach((key,index)=>{
    if(previous[index]===undefined)delete process.env[key];
    else process.env[key]=previous[index];
  }));
  for(const key of keys)process.env[key]=os.tmpdir();
  const {app,course,post}=await fixture(t);
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'mentory-retired-import-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const filename=path.join(directory,'不应读取.txt');
  await fs.writeFile(filename,'退休导入入口不能取到这份内容');
  const fileResult=await post('/api/import',{path:filename,courseId:course.id},410);
  const directoryResult=await post('/api/materials/import-directory',{directory,courseId:course.id,preview:true},410);
  assert.deepEqual([fileResult.code,directoryResult.code],['PATH_IMPORT_RETIRED','PATH_IMPORT_RETIRED']);
  assert.match(fileResult.error,/请上传文件/);
  assert.deepEqual(app.store.getCourse(course.id).materials,[]);
});
