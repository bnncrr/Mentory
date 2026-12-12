import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {PNG} from 'pngjs';
import {createStore} from '../server/store.mjs';
import {archiveCollection,collectionCatalog} from '../server/source-collections.mjs';
import {readPage,readTextWindow,readSavedAttachmentPage,pdfPageImage,saveAnnotation,sourceReferences,referencePrompt} from '../server/reader.mjs';
import {courseFileCount} from '../public/material-index.js';

function onePagePDF({controlGlyph=false,rotation,second=false}={}) {
  const content='BT /F1 12 Tf 15 80 Td (HEADER) Tj '+(controlGlyph?'0 -20 Td (X) Tj 0 -35':'0 -55')+' Td (FOOTER) Tj ET';
  const stream=body=>'<< /Length '+body.length+' >>\nstream\n'+body+'\nendstream';
  const objects=['<< /Type /Catalog /Pages 2 0 R >>',second?'<< /Type /Pages /Count 2 /Kids [3 0 R 6 0 R] >>':'<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica'+(controlGlyph?' /ToUnicode 6 0 R':'')+' >>',stream(content)];
  if(rotation)objects[2]=objects[2].replace('100 100]','100 150] /Rotate '+rotation);
  if(second)objects.push(objects[2].replace(/ \/Rotate \d+/,''));
  if(controlGlyph)objects.push(stream(`/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CMapName /Fixture def
/CMapType 2 def
1 begincodespacerange
<00> <FF>
endcodespacerange
1 beginbfchar
<58> <0001>
endbfchar
endcmap
CMapName currentdict /CMap defineresource pop
end end`));
  let pdf='%PDF-1.4\n';const offsets=[0];
  for(const [i,obj] of objects.entries()){offsets.push(pdf.length);pdf+=(i+1)+' 0 obj\n'+obj+'\nendobj\n';}
  const start=pdf.length,size=offsets.length;
  return Buffer.from(pdf+'xref\n0 '+size+'\n0000000000 65535 f \n'+offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')+'trailer\n<< /Size '+size+' /Root 1 0 R >>\nstartxref\n'+start+'\n%%EOF');
}
test('PDF 中映射到控制字符的字形不影响其余选文和坐标',async()=>{
  const data=await readSavedAttachmentPage({mime:'application/pdf',pages:1},onePagePDF({controlGlyph:true}),{url:'/original',page:1});
  assert.equal(data.kind,'pdf');
  assert.equal(data.image,'/original/page-image?page=1');
  assert.deepEqual(data.words.map(word=>word.text),['HEADER','\uFFFD','FOOTER']);
  assert.ok(data.words.every(word=>word.w>0&&word.h>0&&data.text.slice(word.start,word.start+word.text.length)===word.text));
});
test('班主任 PDF 可按原页预览，移动到课程后沿用该课阅读范围',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'mindalong-archive-pdf-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const store=createStore({dataDir:root});await store.init();
  const {course}=await store.createCourse({name:'阅读'});
  const file=await store.uploadMaterial({teacherId:'advisor',name:'待分课作业.pdf',data:onePagePDF().toString('base64')});
  const loc={courseId:'',id:file.id,page:1};
  const page=await readPage(store,loc);
  assert.match(page.text,/HEADER/);
  assert.match(page.image,/courseId=&id=/);
  const image=await pdfPageImage(store,loc);
  assert.equal(path.dirname(image),path.join(root,'headteacher','reading-cache'));
  assert.ok((await fs.stat(image)).size>0);
  await assert.rejects(sourceReferences(store,'',[{materialId:file.id,page:1}]));
  await assert.rejects(saveAnnotation(store,'',{materialId:file.id,page:1,comment:'记录'}));
  const [ref]=await sourceReferences(store,'advisor',[{materialId:file.id,page:1}]);
  const original=await store.addMessage('advisor',{role:'user',references:[ref],text:'看原页。'});
  const moved=await store.routeMaterial({courseId:course.id,materialId:file.id});
  assert.equal(store.getMessage('advisor',original.id).references[0].url,moved.url);
  assert.match((await readPage(store,{...loc,courseId:'advisor'})).text,/HEADER/);
  await assert.rejects(sourceReferences(store,'advisor',[{materialId:file.id,page:1}]),{status:404});
  await assert.rejects(readPage(store,loc),{status:404});
  await assert.rejects(pdfPageImage(store,loc),{status:404});
  assert.match((await readPage(store,{...loc,courseId:course.id})).text,/HEADER/);
});
test('同一 PDF 可在不同位置批注，框内文字、裁图与实际送模内容一致',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'mindalong-crop-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const store=createStore({dataDir:root});await store.init();
  const {course}=await store.createCourse({name:'阅读'}),courseId=course.id;
  const doc=await store.uploadMaterial({courseId,name:'作业.pdf',data:onePagePDF().toString('base64')});
  const upper={materialId:doc.id,page:1,region:{x:0,y:0,width:1,height:.5}},lower={...upper,region:{...upper.region,y:.5}};
  const [first,second]=await sourceReferences(store,courseId,[upper,lower]);
  const [whole,explicitPage]=await sourceReferences(store,courseId,[{materialId:doc.id},{scope:'file',materialId:doc.id},{materialId:doc.id,page:1}]);
  assert.equal(whole.scope,'file');assert.equal(whole.page,undefined);assert.equal(whole.imagePath,undefined);
  assert.equal(explicitPage.page,1);assert.ok(explicitPage.imagePath);
  assert.match(referencePrompt(whole,false),/整份资料[\s\S]*read_course_material/);
  await assert.rejects(sourceReferences(store,courseId,[{scope:'file',...upper}]),{status:400});
  assert.equal(first.context,'HEADER');assert.equal(second.context,'FOOTER');
  assert.notEqual(first.imagePath,second.imagePath);
  assert.match(referencePrompt({...first,comment:'怎么得到这里？'},false),/物理第 1 页，已框选局部[\s\S]*HEADER[\s\S]*怎么得到这里[\s\S]*仅接收文字/);
  const upperPic=PNG.sync.read(await fs.readFile(first.imagePath));assert.equal(upperPic.width,1350);assert.equal(upperPic.height,675);
  await assert.rejects(sourceReferences(store,courseId,[{...upper,quote:'FOOTER'}]),{status:409});
  const correct={materialId:doc.id,page:1,quote:'HEADER',quoteStart:0};
  assert.equal((await saveAnnotation(store,{courseId,reference:correct})).quoteStart,0);
  await assert.rejects(saveAnnotation(store,{courseId,reference:{...correct,quoteStart:1}}),{status:409});
  const a=await saveAnnotation(store,{courseId,reference:upper});
  assert.equal((await saveAnnotation(store,{courseId,reference:upper})).id,a.id);
  assert.notEqual((await saveAnnotation(store,{courseId,reference:lower})).id,a.id);
  for(const region of [{x:-.5,y:0,width:1,height:.5},{x:.7,y:0,width:.4,height:1},{x:0,y:0,width:0,height:1}]){
    await assert.rejects(sourceReferences(store,courseId,[{materialId:doc.id,region}]),{status:400});
  }
});
test('按文件身份清点目录，附图可框选，跨课程与伪造条目不可引用',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'mindalong-asset-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const src=path.join(root,'source'),dest=path.join(src,'other-folder');await fs.mkdir(dest,{recursive:true});
  await fs.mkdir(path.join(src,'images'));
  const image=new PNG({width:8,height:4});
  for(let i=0;i<32;i++){image.data[4*i+(i%8>=4?2:0)]=255;image.data[4*i+3]=255;}
  await fs.writeFile(path.join(dest,'图:一.png'),PNG.sync.write(image));
  await fs.writeFile(path.join(src,'images','未引用.png'),PNG.sync.write(image));
  const markdown='笔记\n\n![图](other-folder/%E5%9B%BE%3A%E4%B8%80.png#viewport)';
  await fs.writeFile(path.join(src,'教材.md'),markdown);await fs.writeFile(path.join(src,'副本.md'),markdown);
  const store=createStore({dataDir:path.join(root,'data')});await store.init();
  const {course}=await store.createCourse({name:'甲课'}),{course:other}=await store.createCourse({name:'乙课'});
  const result=await archiveCollection(store,{courseId:course.id,directory:src});
  const catalog=await collectionCatalog(store,course.id,result.id),pic=catalog.files.find(f=>f.asset);
  const indexed=catalog.files.filter(f=>!f.asset).map(f=>f.materialId);assert.equal(indexed.length,3);assert.equal(new Set(indexed).size,3);
  assert.equal(pic.relative,'other-folder/图:一.png');
  assert.equal(catalog.files.find(f=>f.relative==='images/未引用.png').asset,false);
  assert.equal(courseFileCount(store.getCourse(course.id)),4);
  const handout='开篇'+ '甲'.repeat(5000)+'中间例题'+ '乙𠮷'.repeat(13000)+'末题';
  const notes=await store.uploadMaterial({courseId:course.id,name:'另加.txt',data:Buffer.from(handout).toString('base64')});
  const [wholeNotes]=await sourceReferences(store,course.id,[{materialId:notes.id,scope:'file'}]);
  assert.equal(wholeNotes.scope,'file');assert.equal(wholeNotes.offset,undefined);
  assert.ok(wholeNotes.context.startsWith('开篇') && wholeNotes.context.includes('中间例题'));
  assert.equal(wholeNotes.nextOffset,wholeNotes.context.length);
  assert.ok(Buffer.byteLength(wholeNotes.context)<=50*1024);
  let text=wholeNotes.context,offset=wholeNotes.nextOffset;
  while(offset!==null){const next=readTextWindow(handout,offset);text+=next.text;offset=next.nextOffset;}
  assert.equal(text,handout);
  assert.match(referencePrompt(wholeNotes,false),new RegExp('fileId='+notes.id));
  assert.match(referencePrompt(wholeNotes,false),new RegExp('offset='+wholeNotes.nextOffset));
  const long={materialId:notes.id,offset:0,quote:handout.slice(0,5002),quoteStart:0,comment:'学生批注'.repeat(1200)};
  assert.equal((await saveAnnotation(store,{courseId:course.id,reference:long})).comment,long.comment);
  assert.equal((await sourceReferences(store,course.id,[long]))[0].context,long.quote);
  assert.equal(courseFileCount(store.getCourse(course.id)),5);
  const region={x:.5,y:0,width:.5,height:1},ref={materialId:pic.materialId,region};
  const [resolved]=await sourceReferences(store,course.id,[ref]);
  const [entireImage]=await sourceReferences(store,course.id,[{scope:'file',materialId:pic.materialId}]);
  assert.equal(entireImage.imageMime,'image/png');
  assert.equal(PNG.sync.read(await fs.readFile(entireImage.imagePath)).width,8);
  assert.match(referencePrompt(entireImage,true),/整张原图/);
  assert.match(referencePrompt(entireImage,false),/仅接收文字/);
  assert.equal(resolved.name,'图:一.png');assert.equal(resolved.imageMime,'image/png');
  const crop=PNG.sync.read(await fs.readFile(resolved.imagePath));assert.equal(crop.width,4);assert.equal(crop.height,4);
  assert.deepEqual([...crop.data.slice(0,4)],[0,0,255,255]);assert.deepEqual((await saveAnnotation(store,{courseId:course.id,reference:ref})).region,region);
  assert.equal((await readPage(store,{courseId:course.id,id:pic.materialId})).kind,'image');
  await assert.rejects(sourceReferences(store,other.id,[ref]),{status:404});
  await assert.rejects(sourceReferences(store,course.id,[{materialId:'entry:'+result.id+':../state.json'}]),{status:404});
  await assert.rejects(sourceReferences(store,course.id,[{materialId:catalog.files.find(f=>f.relative==='教材.md').materialId,region}]),{status:400});
});

test('旋转页校正词框，登记后改写的 PDF 不会命中旧页图或冻结新文字',async t=>{
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'mentory-pdf-version-'));
  t.after(()=>fs.rm(dataDir,{recursive:true,force:true}));
  const store=await createStore({dataDir}).init();
  const {course,teacher}=await store.createCourse({name:'页坐标'});
  const {registerCourseMaterials}=await import('../server/materials.mjs');
  for(const rotation of [90,270]){
    const workPath=rotation+'.pdf',file=path.join(course.workDir,workPath);
    await fs.writeFile(file,onePagePDF({rotation,second:true}));
    const doc=await registerCourseMaterials(store,teacher,{workPath});
    const loc={courseId:course.id,id:doc.id,page:1};
    const page=await readPage(store,loc);
    assert.deepEqual([page.width,page.height,page.pages],[150,100,2]);
    assert.ok(page.words.every(w=>w.x>=0 && w.x+w.w<=page.width && w.y>=0 && w.y+w.h<=page.height));
    const next=await readPage(store,{...loc,page:2});
    assert.deepEqual([next.width,next.height],[100,150]);
    const ref={materialId:doc.id,page:1,region:{x:0,y:0,width:1,height:1}};
    const [saved]=await sourceReferences(store,course.id,[ref]);
    assert.match(saved.context,/HEADER/);
    const image=await pdfPageImage(store,loc);
    const original=await fs.readFile(image);
    assert.equal(PNG.sync.read(original).height,900);
    await fs.writeFile(file,onePagePDF());
    await assert.rejects(readPage(store,loc),{status:409});
    await assert.rejects(sourceReferences(store,course.id,[ref]),{status:409});
    await assert.rejects(pdfPageImage(store,loc),{status:409});
    assert.deepEqual(await fs.readFile(image),original);
  }
});

test('大 PDF 原消息与课堂共用流式核验，旧登记缺页数时也能翻页',async t=>{
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'mentory-large-page-'));
  const {createApp}=await import('../server/app.mjs');
  const app=await createApp({dataDir,port:0,mock:true,keyFile:''});
  t.after(async()=>{await app.close();await fs.rm(dataDir,{recursive:true,force:true});});
  const {store}=app,base=await app.listen();
  const {course,teacher}=await store.createCourse({name:'长篇'});
  const {registerCourseMaterials}=await import('../server/materials.mjs');
  const {checkedSources}=await import('../server/video-classrooms.mjs');
  const workPath='volume.pdf',filename=path.join(course.workDir,workPath);
  const source=onePagePDF({second:true}).toString(),xref=source.indexOf('xref'),pos=201*1024**2;
  const handle=await fs.open(filename,'w');
  try{
    await handle.write(source.slice(0,xref));
    await handle.write(source.slice(xref).replace('startxref\n'+xref,'startxref\n'+pos),pos);
  }finally{await handle.close();}
  const doc=await registerCourseMaterials(store,teacher,{workPath});
  assert.equal(doc.pages,2);
  const message=await store.addMessage(teacher.id,{role:'user',text:'下一页',attachments:[{...doc,pages:null}]});
  const url=base+'/api/teachers/'+encodeURIComponent(teacher.id)+'/messages/'+message.id+'/attachments/0/';
  const page=await (await fetch(url+'page?page=1')).json();
  assert.equal(page.pages,2);
  const image=await fetch(url+'page-image?page=2');
  assert.equal(image.status,200);
  assert.ok((await image.arrayBuffer()).byteLength>0);
  const [ref]=await checkedSources(store,store.getCourse(course.id),[{materialId:doc.id,page:2}]);
  assert.match(ref.summary,/FOOTER/);
});
