import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {wireFixture} from './fixtures/tutor-wire.mjs';
import {learningSourcesMarkdown} from '../server/learning.mjs';

const call=(tool,input={})=>({tool,input});
const say=text=>({text});
const WRITE_TOOLS=['record_learning','write_global_agreement','write_course_agreement',
  'update_plan','forward_student_request'];

async function room(t){
  const fixture=await wireFixture();
  t.after(async()=>{await fixture.close();await rm(fixture.directory,{recursive:true,force:true});});
  await fixture.start({checkTokens:200000});
  const {api}=fixture;
  const {course,teacher}=await api('/api/courses',{name:'会诊证据',teacherName:'课程老师'});
  const {teacher:second}=await api('/api/courses/'+course.id+'/teachers',{name:'习题老师'});
  const {group}=await api('/api/courses/'+course.id+'/groups',{name:'错题会诊',teacherIds:[teacher.id,second.id]});
  const send=async(teacherId,text,steps,extra={})=>{
    const start=fixture.calls.length;
    fixture.queue.push(...steps);
    const {runId}=await api('/api/messages',{teacherId,text,requestId:randomUUID(),...extra});
    const run=await fixture.finished(runId);
    const requests=fixture.calls.slice(start);
    assert.equal(requests.length,steps.length,'模型步骤与预期不同：'+JSON.stringify(requests.map(r=>r.sessionId)));
    assert.equal(fixture.queue.length,0);
    return {run,requests};
  };
  return {fixture,send,api,course,teacher,second,group};
}

async function publishRecord(send,store,course,teacher,attempt) {
  const question='把 20 瓶按 4 箱平均分配，每箱多少瓶？';
  await send(teacher.id,'请先写一道题。',[call('board_problem',{statement:question}),say('先读题，再试算。')]);
  await send(teacher.id,'我独立算出'+attempt,[call('record_learning',{attempt,summary:'独立完成'}),say('答案正确。')]);
  const record=store.getLearningRecords(course.id).find(item=>item.attempt===attempt);
  assert.ok(record,'应有已发布的学习记录');
  return {id:record.id,revision:record.revision,question};
}

test('同课群能引用学习记录，成员请求收到原答证据；跨课群与失配修订照旧被拒；群轮无写工具',{timeout:180000},async t=>{
  const {fixture,send,api,course,teacher,second,group}=await room(t);
  const attempt='答案是 12。';
  const record=await publishRecord(send,fixture.app.store,course,teacher,attempt);
  const ref={type:'learning-record',id:record.id,courseId:course.id,revision:record.revision};

  const groupTurn=await send(group.id,'请习题老师看看这条记录。',[say('原答已经核对。')],
    {contextReferences:[ref,{type:'teacher',id:second.id}]});
  const contexts=groupTurn.requests.map(request=>JSON.stringify(request));
  assert.ok(contexts.some(context=>context.includes(attempt)),
    '群成员请求应含学生原答证据：\n'+contexts.map(c=>c.slice(0,500)).join('\n---\n'));
  for(const request of groupTurn.requests)for(const tool of request.tools||[])
    assert.ok(!WRITE_TOOLS.includes(tool.name),'群轮不应提供写/记录工具：'+tool.name);

  const {course:foreignCourse}=await api('/api/courses',{name:'另一门课',teacherName:'外课老师一'});
  const {teacher:foreignSecond}=await api('/api/courses/'+foreignCourse.id+'/teachers',{name:'外课老师二'});
  const {group:foreignGroup}=await api('/api/courses/'+foreignCourse.id+'/groups',{name:'外课会诊',teacherIds:[foreignCourse.teacherId,foreignSecond.id]});
  const rejected=await fixture.request('/api/messages',{teacherId:foreignGroup.id,text:'请看看这条记录。',
    contextReferences:[ref,{type:'teacher',id:foreignCourse.teacherId}],requestId:randomUUID()});
  assert.equal(rejected.status,400,JSON.stringify(rejected.value));
  assert.equal(rejected.value.code,'LEARNING_RECORD_SCOPE');
  assert.equal(rejected.value.runId,undefined);

  const stale=await fixture.request('/api/messages',{teacherId:group.id,text:'再看看。',
    contextReferences:[{...ref,revision:'stale'},{type:'teacher',id:second.id}],requestId:randomUUID()});
  assert.equal(stale.status,409,JSON.stringify(stale.value));
});

test('群成员 read_shared_course_context 按记录编号读取原答投影，未引用的编号被拒',{timeout:180000},async t=>{
  const {fixture,send,course,teacher,second,group}=await room(t);
  const attempt='8 除以 4 得 2。';
  const record=await publishRecord(send,fixture.app.store,course,teacher,attempt);  const ref={type:'learning-record',id:record.id,courseId:course.id,revision:record.revision};

  const groupTurn=await send(group.id,'请习题老师核对这条记录。',[
    call('read_shared_course_context',{referenceId:record.id}),
    call('read_shared_course_context',{referenceId:'not-referenced'}),
    say('原答与记录一致。')],
    {contextReferences:[ref,{type:'teacher',id:second.id}]});
  const results=groupTurn.requests.at(-1).messages.flatMap(message=>message.content)
    .filter(block=>block.type==='tool_result');
  assert.equal(results.length,2,JSON.stringify(groupTurn.requests.at(-1).messages));
  const [happy,missing]=results;
  assert.equal(happy.is_error,false,JSON.stringify(happy.content));
  assert.ok(JSON.stringify(happy.content).includes(attempt),'投影应含学生原答：'+JSON.stringify(happy.content));
  assert.ok(JSON.stringify(happy.content).includes(record.question),'投影应含原题：'+JSON.stringify(happy.content));
  assert.equal(missing.is_error,true);
  assert.ok(JSON.stringify(missing.content).includes('只能续读学生在这条消息引用的对象'),JSON.stringify(missing.content));
});

test('出处回链：板书事件链到冻结提交且无活板链接，材料移出索引后纯文本，多页 PDF 逐页链接',async()=>{
  globalThis.document={addEventListener(){}};
  const {renderLearningRecords}=await import('../public/learning-records.js');
  const record={id:'record-1',teacherId:'t1',messageId:'m1',revision:'rev',
    summary:'进展',attempt:'答案是 12。',
    exercise:{prompt:{text:'题面文本',pageId:'p1',blockId:'b1',order:1},
      priorPublications:[{text:'当时的板书',pageId:'p1',blockId:'b2',order:2}],
      reply:{text:'回复文本',messageId:'r1',order:3}},
    sources:[{materialId:'gone',name:'旧讲义.pdf',url:'/files/originals/旧讲义.pdf',page:2}]};
  const html=renderLearningRecords([record],{courseId:'c1',files:[{id:'other',name:'别的.pdf',url:'/files/originals/别的.pdf'}]});
  assert.ok(html.includes('#board-submission/t1/m1'),'板书事件应链到学生原答时的冻结提交：'+html);
  assert.ok(!html.includes('#board/'),'不应再出现活板书链接：'+html);
  assert.ok(html.includes('#chat/t1/r1'),'回复事件应链回对话：'+html);
  assert.ok(!html.includes('/files/originals/旧讲义.pdf'),'移出索引的材料不应链出悬空链接：'+html);
  assert.ok(html.includes('▤ 旧讲义.pdf'),'移出索引的材料应渲染纯文本标签：'+html);

  const legacy=renderLearningRecords([{...record,messageId:undefined}],{});
  assert.ok(!legacy.includes('board-submission')&&!legacy.includes('#board/'),
    '无原答消息编号的老数据，板书事件应降级为纯文本：'+legacy);
  assert.ok(legacy.includes('#chat/t1/r1'),'回复事件仍有自己的对话编号，链接保留：'+legacy);

  const gone=learningSourcesMarkdown([{materialId:'gone',name:'旧讲义.pdf',url:'/files/originals/旧讲义.pdf',page:2}],
    [{id:'other',name:'别的.pdf',url:'/files/originals/别的.pdf'}],relative=>'files/'+relative);
  assert.ok(!gone.includes('](')&&!gone.includes('/files/'),'移出索引后 LEARNING.md 应为纯文本标签：'+gone);
  assert.ok(gone.includes('旧讲义'),gone);

  const pages=learningSourcesMarkdown([{materialId:'f1',name:'讲义.pdf',url:'/files/originals/讲义.pdf',pages:[3,5]}],
    [{id:'f1',name:'讲义.pdf',url:'/files/originals/讲义.pdf'}],relative=>'files/'+relative);
  assert.equal(pages.split('](').length-1,2,'多页 PDF 应逐页生成链接：'+pages);
  assert.ok(pages.includes('#page=3')&&pages.includes('#page=5'),'应含两个逐页锚点：'+pages);
  assert.ok(pages.includes('第 3 页')&&pages.includes('第 5 页'),'逐页标签应各自标明页码：'+pages);

  const single=learningSourcesMarkdown([{materialId:'f1',name:'讲义.pdf',url:'/files/originals/讲义.pdf',page:2}],
    [{id:'f1',name:'讲义.pdf',url:'/files/originals/讲义.pdf'}],relative=>'files/'+relative);
  assert.equal(single.split('](').length-1,1,'单页 PDF 保持一个链接：'+single);
  assert.ok(single.includes('#page=2'),'单页 PDF 保留页码锚点：'+single);
});

test('出处缺省与跨科同名：缺网址不抛错，跨课同名不被顶替，页码缺省不伪造锚点，相对路径单次编码',async()=>{
  globalThis.document={addEventListener(){}};
  const {renderLearningRecords}=await import('../public/learning-records.js');
  const html=renderLearningRecords([{id:'r1',sources:[
    {name:'手写讲义.pdf',page:2},
    {materialId:'m1',name:'只有编号.pdf'}]}],{});
  assert.ok(html.includes('手写讲义.pdf · 第 2 页'),html);
  assert.ok(html.includes('只有编号.pdf'),html);
  assert.ok(!html.includes('undefined')&&!html.includes('href=""'),'缺网址的来源应渲染为纯文本：'+html);

  const ownFiles=[{id:'own-1',name:'同名讲义.pdf',url:'/files/courses/c1/originals/own-同名讲义.pdf'}];
  const foreign=learningSourcesMarkdown([{materialId:'foreign-1',name:'同名讲义.pdf',url:'/files/courses/c2/originals/foreign-同名讲义.pdf',page:2}],
    ownFiles,relative=>'files/'+relative);
  assert.ok(!foreign.includes(']('),'外课同名资料不得被本课同名资料顶替成链接：'+foreign);
  assert.ok(foreign.includes('同名讲义.pdf'),foreign);
  assert.ok(!foreign.includes('c1'),foreign);

  const special='第一章 #函数 (上) 100%.pdf';
  const rel='originals/abcd1234-'+special;
  const markdownPath=path=>path.split('/').map(part=>encodeURIComponent(part).replaceAll('(','%28').replaceAll(')','%29')).join('/');
  const encoded=encodeURIComponent(special).replaceAll('(','%28').replaceAll(')','%29');
  const md=learningSourcesMarkdown([{materialId:'f1',name:special,pages:[3,5]}],
    [{id:'f1',name:special,relativePath:rel,url:'/files/courses/c1/'+markdownPath(rel)}],markdownPath);
  assert.equal(md.split('](').length-1,2,md);
  for(const page of [3,5])assert.ok(md.includes('](originals/abcd1234-'+encoded+'#page='+page+')'),'相对路径应单次编码并带页码锚点：'+md);
  assert.ok(md.includes('%23')&&md.includes('%25.pdf')&&md.includes('%20'),md);
  assert.ok(!md.includes('%25E7')&&!md.includes('%2520')&&!md.includes('%2523'),'不应双重编码：'+md);

  const noPage=learningSourcesMarkdown([{materialId:'f1',name:special}],
    [{id:'f1',name:special,relativePath:rel,url:'/files/courses/c1/'+markdownPath(rel)}],markdownPath);
  assert.equal(noPage.split('](').length-1,1,noPage);
  assert.ok(noPage.includes('](originals/abcd1234-'+encoded+')'),noPage);
  assert.ok(!noPage.includes('#page='),'没有页码时不应出现页码锚点：'+noPage);
  assert.ok(!noPage.includes('第 '),'没有页码时标签不应写页数：'+noPage);
});

test('两门课同名特殊字符资料：各引各课、跨科引用被拒、LEARNING.md 出处单次编码',{timeout:180000},async t=>{
  const fixture=await wireFixture();
  t.after(async()=>{await fixture.close();await rm(fixture.directory,{recursive:true,force:true});});
  await fixture.start({checkTokens:200000});
  const {api}=fixture;
  const {course:own,teacher:ownTeacher}=await api('/api/courses',{name:'函数专题',teacherName:'本课老师'});
  const {course:other,teacher:otherTeacher}=await api('/api/courses',{name:'几何专题',teacherName:'外课老师'});
  const name='第一章 #函数 (上) 100%.md';
  const upload=(courseId,text)=>fixture.app.store.uploadMaterial({courseId,name,data:Buffer.from(text).toString('base64')});
  const ownFile=await upload(own.id,'# 本课讲义\n\n本课专属内容：定义域要写成集合。\n');
  const otherFile=await upload(other.id,'# 外课讲义\n\n外课专属内容：先画单位圆。\n');
  assert.notEqual(ownFile.id,otherFile.id);
  assert.notEqual(ownFile.url,otherFile.url);

  const send=async(teacherId,text,steps,extra={})=>{
    const start=fixture.calls.length;
    fixture.queue.push(...steps);
    const runId=(await api('/api/messages',{teacherId,text,requestId:randomUUID(),...extra})).runId;
    const run=await fixture.finished(runId);
    assert.equal(run.status,'complete',run.error);
    const requests=fixture.calls.slice(start);
    assert.equal(requests.length,steps.length);
    assert.equal(fixture.queue.length,0);
    return {run,requests};
  };
  const resultsOf=request=>request.messages.flatMap(message=>Array.isArray(message.content)?message.content:[])
    .filter(block=>block.type==='tool_result');

  const recorded=await send(ownTeacher.id,'我读到「定义域要写成集合」这句，记一下。',[
    call('record_learning',{summary:'读了讲义开头',attempt:'定义域要写成集合'}),say('记下了。')],
    {references:[{materialId:ownFile.id}]});
  const ownErrors=resultsOf(recorded.requests.at(-1)).filter(block=>block.is_error);
  assert.equal(ownErrors.length,0,'本课引用自己的资料应写入成功：'+JSON.stringify(ownErrors.map(block=>block.content)));
  const ownRecords=fixture.app.store.getLearningRecords(own.id);
  const saved=ownRecords.find(record=>record.attempt==='定义域要写成集合');
  assert.ok(saved,'应有学习记录');
  const source=saved.sources.find(item=>item.materialId===ownFile.id);
  assert.ok(source,'出处应指向本课自己的资料：'+JSON.stringify(saved.sources));
  assert.equal(source.url,ownFile.url);
  assert.equal(source.name,name);
  assert.equal(source.page,undefined,'整份引用没有页码，不应虚构页码');
  const fetched=await fixture.fetchApp(ownFile.url);
  assert.equal(fetched.status,200,'记录里的资料链接应能打开');
  assert.ok((await fetched.text()).includes('本课专属内容'));

  const workDir=fixture.app.store.getCourse(own.id).workDir;
  const learning=await readFile(join(workDir,'LEARNING.md'),'utf8');
  const encodedName=encodeURIComponent(name).replaceAll('(','%28').replaceAll(')','%29');
  const ownRel=ownFile.relativePath;
  assert.ok(ownRel.endsWith(name),ownRel);
  const expectedHref=ownRel.slice(0,ownRel.length-name.length)+encodedName;
  assert.ok(learning.includes(']('+expectedHref+')'),'LEARNING.md 出处链接应按路径段单次编码：\n'+learning);
  assert.ok(learning.includes('第一章 #函数 (上) 100%.md'),'标签保留资料原名：\n'+learning);
  assert.ok(!learning.includes('%25E7')&&!learning.includes('%2520')&&!learning.includes('%2523'),'不应双重编码：\n'+learning);
  const otherDigest=otherFile.relativePath.split('/').pop().split('-')[0];
  assert.ok(!learning.includes(otherDigest),'本课 LEARNING.md 不应出现外课资料：\n'+learning);

  const foreign=await send(ownTeacher.id,'看看另一门课的同名资料并引用它。',[
    call('read_course_material',{fileId:otherFile.id}),
    call('record_learning',{summary:'误引外课资料',attempt:'定义域要写成集合',sources:[{fileId:otherFile.id}]}),
    say('无法读取和引用外课资料。')],
    {references:[{materialId:ownFile.id}]});
  const foreignErrors=resultsOf(foreign.requests.at(-1)).filter(block=>block.is_error);
  assert.equal(foreignErrors.length,2,'读外课资料与引用外课资料都应被拒：'+JSON.stringify(resultsOf(foreign.requests.at(-1)).map(block=>block.content)));
  const foreignText=JSON.stringify(foreignErrors.map(block=>block.content));
  assert.ok(foreignText.includes('未找到此资料'),foreignText);
  assert.ok(foreignText.includes('不在本课资料索引中'),foreignText);
  assert.equal(fixture.app.store.getLearningRecords(own.id).length,1,'被拒的外课引用不得留下学习记录');

  await send(otherTeacher.id,'我读到「先画单位圆」这句，记一下。',[
    call('record_learning',{summary:'读了外课讲义',attempt:'先画单位圆'}),say('记下了。')],
    {references:[{materialId:otherFile.id}]});
  const otherRecords=fixture.app.store.getLearningRecords(other.id);
  assert.equal(otherRecords.length,1);
  assert.equal(otherRecords[0].sources.find(item=>item.materialId===otherFile.id)?.url,otherFile.url);
  const otherLearning=await readFile(join(fixture.app.store.getCourse(other.id).workDir,'LEARNING.md'),'utf8');
  assert.ok(otherLearning.includes('](originals/'),otherLearning);
  const ownDigest=ownFile.relativePath.split('/').pop().split('-')[0];
  assert.ok(!otherLearning.includes(ownDigest),'外课 LEARNING.md 不应出现本课资料：\n'+otherLearning);
});
