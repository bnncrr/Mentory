import assert from 'node:assert/strict';
import test from 'node:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { registerCourseMaterials } from '../server/materials.mjs';
import { createStore } from '../server/store.mjs';
import { archiveCollection, inspectCollection, verifyCollection } from '../server/source-collections.mjs';
import { directoryAction } from '../server/library-directory.mjs';
import { materialPdf } from './fixtures/material-pdf.mjs';

test('原件归档不限普通文件体积，图片仍受限，超出正文预算只存原件',async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'mentory-directory-size-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=join(root,'source');
  await fs.mkdir(source);
  const MiB=1024**2;
  const sizes={'large.PDF':200*MiB,'overflow.pdf':200*MiB+1,'notes.md':50*MiB,'overflow.md':50*MiB+1,'over.png':50*MiB+1};
  for(const [name,size] of Object.entries(sizes)){
    const file=await fs.open(join(source,name),'wx');
    try{await file.truncate(size);}finally{await file.close();}
  }
  const inventory=await inspectCollection(source);
  assert.deepEqual(inventory.files.map(({relative,size})=>[relative,size]),
    ['large.PDF','notes.md','overflow.md','overflow.pdf'].map(name=>[name,sizes[name]]));
  assert.deepEqual(inventory.skipped.map(({relative,reason})=>[relative,reason]),[
    ['over.png','图片超过 50 MiB'],
  ]);
  const store=await createStore({dataDir:join(root,'data')}).init();
  const {course}=await store.createCourse({name:'大文件目录'});
  const advisor=store.getTeacher('advisor');
  const target=join(course.workDir,'overflow.md');
  await fs.copyFile(join(source,'overflow.md'),target);
  const archived=await registerCourseMaterials(store,advisor,{courseId:course.id,workPath:target});
  assert.equal(archived.size,sizes['overflow.md']);
  assert.equal(archived.textPath,null);
});

test('directory import keeps ordinary source files with protected names separate from the workspace documents', async t=>{
  const root = await fs.mkdtemp(join(tmpdir(),'mentory-source-import-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source = join(root,'source');
  await fs.mkdir(join(source,'chapter'),{recursive:true});
  const files = ['AGENTS.md','INDEX.md','LEARNING.md','chapter/AGENTS.md','chapter/INDEX.md','chapter/LEARNING.md','chapter/notes.md','~$temporary.md'];
  await Promise.all(files.map(name=>fs.writeFile(join(source,name),'fixture '+name)));
  const store = createStore({dataDir:join(root,'data')});
  await store.init();
  const {course} = await store.createCourse({name:'历史'});
  const managedAgreement=await fs.readFile(join(course.workDir,'AGENTS.md'),'utf8');
  const other = (await store.createCourse({name:'第二门课'})).course;
  const input = {courseId:course.id,directory:source};
  const preview = await archiveCollection(store,{...input,preview:true});
  assert.equal(preview.skipped,1);
  assert.equal(preview.uniqueDocuments,7);
  const receipt = await archiveCollection(store,{...input,expectedId:preview.id});
  assert.equal(receipt.uniqueDocuments,7);
  assert.deepEqual(store.getCourse(course.id).materials.map(item=>item.name).sort(),['AGENTS.md','AGENTS.md','INDEX.md','INDEX.md','LEARNING.md','LEARNING.md','notes.md']);
  assert.equal(await fs.readFile(join(course.workDir,'AGENTS.md'),'utf8'),managedAgreement);
  assert.ok(store.getCourse(course.id).materials.every(item=>item.relativePath.startsWith('source-collections/')));
  assert.equal((await archiveCollection(store,input)).duplicate,true);
  const options = {courseId:course.id};
  await fs.symlink(join(source,'AGENTS.md'),join(source,'alias.md'));
  const tutor=store.getTeacher(course.teacherId);
  const copied=join(tutor.workDir,'课内核对');
  for (const name of ['AGENTS.md','INDEX.md','LEARNING.md','chapter/AGENTS.md','chapter/INDEX.md','chapter/LEARNING.md']) {
    await fs.mkdir(join(copied,name,'..'),{recursive:true});
    await fs.copyFile(join(source,name),join(copied,name));
    await assert.rejects(registerCourseMaterials(store,tutor,{...options,workPath:'课内核对/'+name}),{code:'RESERVED_MATERIAL'});
  }
  await fs.symlink(join(source,'AGENTS.md'),join(copied,'alias.md'));
  await assert.rejects(registerCourseMaterials(store,tutor,{...options,workPath:'课内核对/alias.md'}),{code:'MATERIAL_LINK'});
  await assert.rejects(registerCourseMaterials(store,tutor,{...options,workPath:join(other.workDir,'INDEX.md')}),{code:'MATERIAL_LINK'});
  await assert.rejects(registerCourseMaterials(store,tutor,{courseId:other.id,workPath:'INDEX.md'}),{code:'COURSE_MISMATCH'});
  for (const name of ['agents.MD','INDEX.md','LEARNING.md']) {
    await assert.rejects(store.uploadMaterial({...options,name,data:'YQ=='}),{code:'RESERVED_MATERIAL'});
    await fs.writeFile(join(course.workDir,'originals',name),'fixture');
  }
  const scan = await store.scanMaterials(options);
  assert.equal(scan.imported,0);
  assert.deepEqual(scan.skipped.map(item=>item.code),Array(3).fill('RESERVED_MATERIAL'));
});

test('short digital PDF and image-only PDF remain separate in directory extraction counts', async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'mentory-directory-pdf-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=join(root,'source');
  await fs.mkdir(source);
  await fs.writeFile(join(source,'Digital.pdf'),materialPdf(['Short page', 'Second page']));
  await fs.writeFile(join(source,'Scan.pdf'),materialPdf([null]));
  const store=await createStore({dataDir:join(root,'data')}).init();
  const {course}=await store.createCourse({name:'纸面文件'});
  const result=await archiveCollection(store,{courseId:course.id,directory:source});
  assert.deepEqual([result.searchable,result.scannedPdfs,result.otherWithoutText],[1,1,0]);
  const [digital,scan]=store.getCourse(course.id).materials;
  assert.equal(digital.pages,2);
  assert.equal(scan.pages,1);
  assert.match(await fs.readFile(digital.textPath,'utf8'),/PDF 第 2 页\n\nSecond page/);
  assert.equal(scan.textPath,null);
});

test('directory inventory binds approved paths and separates actual extraction from companion assets', async t=>{
  const root=await fs.mkdtemp(join(tmpdir(),'mentory-directory-inventory-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=join(root,'source'), other=join(root,'outside');
  await fs.mkdir(join(source,'images'),{recursive:true});
  await fs.mkdir(other);
  await Promise.all([
    fs.writeFile(join(source,'讲义.md'),'可检索正文\n\n![图](images/配图.png)'),
    fs.writeFile(join(source,'讲义副本.md'),'可检索正文\n\n![图](images/配图.png)'),
    fs.writeFile(join(source,'无正文.txt'),'  \n'),
    fs.writeFile(join(source,'images','配图.png'),'fixture pixels'),
  ]);
  const store=await createStore({dataDir:join(root,'data')}).init();
  const {course}=await store.createCourse({name:'目标目录'});
  const courseId=course.id;
  await directoryAction(store,courseId,{action:'mkdir',path:'本学期'});
  await directoryAction(store,courseId,{action:'mkdir',path:'下学期'});
  const input={courseId,directory:source,folder:'本学期'};
  const preview=await archiveCollection(store,{...input,preview:true});
  assert.deepEqual([preview.documents,preview.newDocuments,preview.duplicateDocuments,preview.assets,preview.skipped],[3,3,0,1,0]);
  assert.equal(preview.uniqueDocuments,2);
  assert.equal(preview.searchable,undefined);
  await fs.writeFile(join(source,'~$temporary.md'),'应跳过但需重新盘点');
  await assert.rejects(archiveCollection(store,{...input,expectedId:preview.id,expectedFingerprint:preview.previewFingerprint}),
    {code:'IMPORT_SOURCE_CHANGED'});
  assert.deepEqual(store.getCourse(courseId).collections??[],[]);
  const current=await archiveCollection(store,{...input,preview:true});
  assert.equal(current.id,preview.id);
  assert.notEqual(current.previewFingerprint,preview.previewFingerprint);
  await assert.rejects(registerCourseMaterials(store,store.getTeacher(course.teacherId),{workPath:other}),{code:'MATERIAL_LINK'});
  await assert.rejects(archiveCollection(store,{...input,folder:'下学期',expectedFingerprint:current.previewFingerprint}),
    {code:'IMPORT_SOURCE_CHANGED'});
  const approved={...input,expectedId:current.id,expectedFingerprint:current.previewFingerprint};
  const competing={...input,folder:'下学期'};
  const competingPreview=await archiveCollection(store,{...competing,preview:true});
  const outcomes=await Promise.allSettled([archiveCollection(store,approved),
    archiveCollection(store,{...competing,expectedId:competingPreview.id,expectedFingerprint:competingPreview.previewFingerprint})]);
  const winner=outcomes.findIndex(outcome=>outcome.status==='fulfilled');
  assert.notEqual(winner,-1);
  assert.equal(outcomes[1-winner].reason?.code,'IMPORT_TARGET_CHANGED');
  const result=outcomes[winner].value;
  assert.deepEqual([result.newDocuments,result.duplicateDocuments,result.skipped,result.assets,
    result.searchable,result.scannedPdfs,result.otherWithoutText],[3,0,1,1,2,0,1]);
  assert.equal(store.getCourse(courseId).collectionParents[result.id],winner===0?'本学期':'下学期');
  const contents=await verifyCollection(store,courseId,result.id);
  assert.equal(contents.verified,4);
  const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
  for (const file of store.getCourse(courseId).materials) {
    assert.equal(hash(await fs.readFile(file.sourcePath)),file.sha256);
    assert.equal(hash(await fs.readFile(file.path)),file.sha256);
  }
});
