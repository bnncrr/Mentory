import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {boardReferenceHash} from '../public/board-reference.js';
import {randomUUID} from 'node:crypto';
import {readFile,rm} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
import {wireFixture} from './fixtures/tutor-wire.mjs';
import {learningSourcesMarkdown} from '../server/learning.mjs';

const call=(tool,input={})=>({tool,input});
const say=text=>({text});
const PRIVATE_TOOLS=['record_learning','write_global_agreement','write_course_agreement',
  'update_plan','forward_student_request'];

async function room(t){
  const fixture=await wireFixture();
  t.after(async()=>{await fixture.close();await rm(fixture.directory,{recursive:true,force:true});});
  await fixture.start({checkTokens:1000000});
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
  await send(teacher.id,'我独立算出'+attempt,[call('record_learning',{attempt,summary:'独立完成'}),say('已收到原答。')]);
  const record=store.getLearningRecords(course.id).find(item=>item.attempt===attempt);
  assert.ok(record,'应有已发布的学习记录');
  return {id:record.id,revision:record.revision,question};
}

test('同课群能引用学习记录，成员请求收到原答证据；跨课群与失配修订照旧被拒；群成员不获得私聊记录和约定写工具',{timeout:180000},async t=>{
  const {fixture,send,api,course,teacher,second,group}=await room(t);
  const attempt='答案是 5。';
  const record=await publishRecord(send,fixture.app.store,course,teacher,attempt);
  const ref={type:'learning-record',id:record.id,courseId:course.id,revision:record.revision};

  const groupTurn=await send(group.id,'请习题老师看看这条记录。',[say('原答已经核对。')],
    {contextReferences:[ref,{type:'teacher',id:second.id}]});
  const contexts=groupTurn.requests.map(request=>JSON.stringify(request));
  assert.ok(contexts.some(context=>context.includes(attempt)),
    '群成员请求应含学生原答证据：\n'+contexts.map(c=>c.slice(0,500)).join('\n---\n'));
  for(const request of groupTurn.requests)for(const tool of request.tools||[])
    assert.ok(!PRIVATE_TOOLS.includes(tool.name),'群轮不应提供私聊工具：'+tool.name);

  const {course:foreignCourse}=await api('/api/courses',{name:'另一门课',teacherName:'外课老师一'});
  const {teacher:foreignSecond}=await api('/api/courses/'+foreignCourse.id+'/teachers',{name:'外课老师二'});
  const {group:foreignGroup}=await api('/api/courses/'+foreignCourse.id+'/groups',{name:'外课会诊',teacherIds:[foreignCourse.teacherId,foreignSecond.id]});
  const before=fixture.app.store.getSnapshot();
  const rejected=await fixture.request('/api/messages',{teacherId:foreignGroup.id,text:'请看看这条记录。',
    contextReferences:[ref,{type:'teacher',id:foreignCourse.teacherId}],requestId:randomUUID()});
  assert.equal(rejected.status,400,JSON.stringify(rejected.value));
  assert.equal(rejected.value.code,'LEARNING_RECORD_SCOPE');
  assert.equal(rejected.value.runId,undefined);

  const stale=await fixture.request('/api/messages',{teacherId:group.id,text:'再看看。',
    contextReferences:[{...ref,revision:'stale'},{type:'teacher',id:second.id}],requestId:randomUUID()});
  assert.equal(stale.status,409,JSON.stringify(stale.value));
  assert.equal(stale.value.runId,undefined);
  const after=fixture.app.store.getSnapshot();
  for(const key of ['runs','messages','learningRecords'])assert.deepEqual(after[key],before[key]);
});

test('群成员 read_shared_course_context 按记录编号读取原答投影，未引用的编号被拒',{timeout:180000},async t=>{
  const {fixture,send,course,teacher,second,group}=await room(t);
  const other=await publishRecord(send,fixture.app.store,course,teacher,'未选的原答。');
  const attempt='1234567890'.repeat(40000)+'END_MARK';
  const record=await publishRecord(send,fixture.app.store,course,teacher,attempt);
  const ref={type:'learning-record',id:record.id,courseId:course.id,revision:record.revision};
  let first;
  const groupTurn=await send(group.id,'请习题老师核对这条记录。',[
    request=>{
      const blocks=[request.system,...request.messages.map(m=>m.content)].flat();
      const lines=blocks.flatMap(block=>(block?.text??block).split?.('\n')??[]);
      for(const line of lines){
        if(!line.includes(record.id) || !line.includes('[{'))continue;
        const rows=JSON.parse(line.slice(line.indexOf('[{')));
        first=rows.find(row=>row.recordId===record.id);
        if(first)break;
      }
      return call('read_shared_course_context',{referenceId:record.id,offset:first.nextOffset});
    },
    call('read_shared_course_context',{referenceId:other.id}),
    say('原答与记录一致。')],
    {contextReferences:[ref,{type:'teacher',id:second.id}]});
  assert.deepEqual(Object.keys(first).sort(),['content','courseId','nextOffset','recordId','revision']);
  assert.equal(first.recordId,record.id);
  assert.equal(first.courseId,course.id);
  assert.equal(first.revision,record.revision);
  assert.equal(first.nextOffset,first.content.length);
  assert.ok(!JSON.stringify(groupTurn.requests[0]).includes('END_MARK'));
  const results=groupTurn.requests.at(-1).messages.flatMap(message=>message.content)
    .filter(block=>block.type==='tool_result');
  assert.equal(results.length,2);
  const [happy,missing]=results;
  assert.equal(happy.is_error,false,JSON.stringify(happy.content));
  const rest=JSON.parse(happy.content[0].text);
  assert.equal(rest.nextOffset,undefined);
  const whole=first.content+rest.content;
  assert.equal(whole.length,JSON.stringify({question:record.question,studentAttempt:attempt}).length);
  assert.deepEqual(JSON.parse(whole),{question:record.question,studentAttempt:attempt});
  assert.equal(missing.is_error,true);
  assert.ok(!JSON.stringify(missing.content).includes('未选的原答'));
});

test('Chromium 学习记录仅在原答引用题面时打开对应的冻结板书',{timeout:120000},async t=>{
  const {fixture,send,course,teacher}=await room(t);
  const store=fixture.app.store;
  const question='四除以二等于几？';
  await send(teacher.id,'写一道题。',[call('board_problem',{statement:question,step:'先列算式。'}),say('请作答。')]);
  const answer=async(attempt,extra)=>{
    await send(teacher.id,attempt,[call('record_learning',{attempt,summary:'完成尝试'}),say('已收到。')],extra);
    return store.getLearningRecords(course.id).find(record=>record.attempt===attempt);
  };
  const plain=await answer('我的答案是二。');
  assert.equal(plain.exercise.prompt.text,question);
  const board=store.getBoard(teacher.id);
  const sheet=board.pages.find(page=>page.id===plain.exercise.prompt.pageId);
  const refs=await Promise.all([...sheet.blocks].reverse().map(async block=>({
    pageId:sheet.id,blockId:block.id,sourceHash:await boardReferenceHash(block),
  })));
  assert.equal(refs.length,2);
  assert.equal(refs[1].blockId,plain.exercise.prompt.blockId);
  const saved=await answer('列式 4÷2=2。',{boardReferences:refs});
  const frozen=store.getMessage(teacher.id,saved.messageId).submission.board;
  assert.equal(frozen.version,board.version);
  assert.equal(frozen.currentPageId,sheet.id);
  const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const page=await browser.newPage();
  const open=async record=>{
    await page.goto(fixture.base+'/#records/'+course.id+'/'+record.id);
    await page.waitForFunction(id=>document.activeElement.dataset.recordId===id,record.id);
    const article=page.locator('[data-record-id="'+record.id+'"]');
    await article.locator('summary').first().click();
    assert.ok((await article.innerText()).includes(question));
    return article;
  };
  const text=await open(plain);
  assert.equal(await text.locator('a[href^="#board-submission/"]').count(),0);
  assert.equal(await text.locator('[data-record-message]').count(),1);
  const cited=await open(saved);
  const link=cited.locator('details').first().locator('a.record-source');
  const hash='#board-submission/'+encodeURIComponent(teacher.id)+'/'+saved.messageId+'/2';
  assert.equal(await cited.locator('[data-record-snapshot]').count(),1);
  assert.equal(await link.getAttribute('href'),hash);
  await link.click();
  const target=page.locator('dialog.board-history[open] .board-reference-target');
  await target.waitFor({state:'visible'});
  assert.equal(new URL(page.url()).hash,hash);
  assert.equal(await target.getAttribute('data-block-id'),refs[1].blockId);
  assert.ok((await target.innerText()).includes(question));
});

test('出处回链：缺少板书引用时不生成跳转，材料移出索引后纯文本',async()=>{
  const {renderLearningRecords}=await import('../public/learning-records.js');
  const record={id:'record-1',teacherId:'t1',messageId:'m1',revision:'rev',
    summary:'进展',attempt:'答案是 5。',
    exercise:{prompt:{text:'题面文本',pageId:'p1',blockId:'b1',order:1},
      priorPublications:[{text:'当时的板书',pageId:'p1',blockId:'b2',order:2}],
      reply:{text:'回复文本',messageId:'r1',order:3}},
    sources:[{materialId:'gone',name:'旧讲义.pdf',url:'/files/originals/旧讲义.pdf',page:2}]};
  const html=renderLearningRecords([record],{courseId:'c1',files:[{id:'other',name:'别的.pdf',url:'/files/originals/别的.pdf'}]});
  assert.ok(!html.includes('#board-submission/'),html);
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
});

test('Web 与 Markdown 逐页定位同一登记文件，身份冲突与失效地址只显示标签',async()=>{
  const {renderLearningRecords}=await import('../public/learning-records.js');
  const url='/files/a%23b.pdf';
  const files=[{id:'i',name:'讲义.pdf',url},{id:'j',name:'另一份.pdf',url:'/files/b.pdf'}];
  const links=(source,expected)=>{
    const html=renderLearningRecords([{id:'r',sources:[source]}],{files});
    const md=learningSourcesMarkdown([source],files);
    assert.deepEqual([...html.matchAll(/href="([^"]+)"/g)].map(match=>match[1]),expected);
    assert.deepEqual([...md.matchAll(/\]\(([^)]+)\)/g)].map(match=>match[1]),expected);
    for(const page of source.pages??[]){
      assert.ok(html.includes('第 '+page+' 页'));
      assert.ok(md.includes('第 '+page+' 页'));
    }
  };
  links({materialId:'i',pages:[3,5]},[url+'#page=3',url+'#page=5']);
  links({materialId:'i',url:url+'#page=2',page:4},[url+'#page=4']);
  links({url:url+'#page=2'},[url+'#page=2']);
  links({materialId:'i',pageNumber:'2'},[url+'#page=2']);
  links({materialId:'gone',url},[]);
  links({materialId:'i',url:'/files/b.pdf',page:6},[]);
  links({url:'/files/gone.pdf'},[]);
});

test('出处缺省与跨科同名：缺网址不抛错，跨课同名不被顶替，页码缺省不伪造锚点',async()=>{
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

  assert.equal(learningSourcesMarkdown([{materialId:'own-1'}],ownFiles),
    '[同名讲义.pdf](/files/courses/c1/originals/own-同名讲义.pdf)');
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
  const href=learning.match(/\]\((originals\/[^)]+)\)/)?.[1];
  assert.ok(href && !href.includes('#'),learning);
  assert.equal(decodeURIComponent(href),ownFile.relativePath);
  assert.ok((await readFile(new URL(href,pathToFileURL(join(workDir,'LEARNING.md'))),'utf8')).includes('本课专属内容'));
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
