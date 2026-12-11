import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server/app.mjs';
import {createRuntime} from '../server/runtime/index.mjs';
import {createStore} from '../server/store.mjs';
import {teachingTools} from '../server/teaching-tools.mjs';
import {evidenceHash} from '../server/submission-evidence.mjs';
import {PNG} from 'pngjs';

import { respond } from './fixtures/anthropic-wire.mjs';

for (const vision of [true,false]) test('历史板书点读走真实模型请求，视觉支持='+vision,{timeout:30000},async t=>{
  const root=await mkdtemp(join(tmpdir(),'mentory-history-wire-'));
  const dataDir=join(root,'workspace');
  const keyFile=join(root,'fixture-key');
  await writeFile(keyFile,'sk\x2doffline-frozen-board',{mode:0o600});
  const store=createStore({dataDir});await store.init();
  const {course,teacher}=await store.createCourse({name:'图形'});
  const board=store.getBoard(teacher.id), subdir=join(dataDir,'submissions');
  await mkdir(subdir,{recursive:true});
  const figure=new PNG({width:32,height:32});figure.data.fill(255);figure.data[0]=20;
  const bytes=PNG.sync.write(figure);
  await writeFile(join(subdir,'drawing.png'),bytes);
  await writeFile(join(subdir,'unverified.png'),bytes);
  await writeFile(join(subdir,'broken.png'),bytes.subarray(0,16));
  await symlink(join(subdir,'drawing.png'),join(subdir,'linked.png'));
  for(const id of ['drawing','broken','linked','missing','unverified']){
    const imageSha256=id==='unverified'?undefined:evidenceHash(id==='broken'?bytes.subarray(0,16):bytes);
    await store.addMessage(teacher.id,{id,role:'user',text:'旧稿',submission:{id,board,pageId:board.currentPageId,imageUrl:'/files/submissions/'+id+'.png',imageSha256}});
  }
  const frozen=structuredClone(board);
  const submittedPage=frozen.pages[0];
  submittedPage.blocks.push(
    {id:'long',type:'markdown',markdown:'陈述条件。'.repeat(4200)},
    {id:'target',type:'markdown',markdown:'很长的前文。'.repeat(2000)+'在第八行使用换元。'},
    {id:'slider',type:'widget',widget:{title:'区间长度',html:'NOT_A_STUDENT_OBSERVATION',state:{observation:{status:'captured',controls:{u:'0.50'},readouts:{'实测长度':'0.7071'},previous:{controls:{u:'0.25'},readouts:{'实测长度':'0.5000'}}}}}});
  submittedPage.ink.push({id:'arrow',kind:'arrow',points:[[10,1550],[220,1570]],anchor:{status:'matched',basis:'tip',observedAt:'submission',targets:[{blockId:'target',kind:'formula',excerpt:'f_U(u)=1/(2 sqrt(u))'}]}});
  submittedPage.height=2000;
  const oldBoard=structuredClone(frozen);
  oldBoard.pages[0].ink=[];
  frozen.pages.push({id:'yesterday',title:'上一页的第九题',ink:[],notes:[],blocks:[]});
  const live=store.getBoard(teacher.id);
  live.pages[0].blocks=[{id:'changed',type:'markdown',markdown:'本轮随后订正的式子'}];
  await store.saveBoard(teacher.id,live,{expectedVersion:live.version});
  const submission={board:frozen,pageId:submittedPage.id,viewport:{height:220,width:400,scrollY:0},captureScale:1,snapshotWidgetMismatches:[{pageId:submittedPage.id,blockId:'slider',reason:'different'}]};
  const wire=[];
  const reads=[{source:'history'},{messageId:'linked'},{messageId:'broken'},{messageId:'missing'},{messageId:'unverified'},
    {messageId:'drawing'},{messageId:'drawing',pageId:board.currentPageId}];
  const server=http.createServer(async(req,res)=>{
    if (!req.url.endsWith('/messages')){res.writeHead(200,{'content-type':'application/json'});return res.end(JSON.stringify({data:[{id:'deepseek-flash'}]}));}
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);if(!body.tools?.length)return respond(res,{text:'课堂'});
    const input=reads[wire.length];
    if(!wire.length){
      const next=store.getBoard(teacher.id);
      next.pages[0].blocks[0].markdown='第二步新写入的判断';
      await store.saveBoard(teacher.id,next,{expectedVersion:next.version});
    }
    wire.push(body);respond(res,input?{tool:'board_read',input}:{text:'我们回到上次的板书。'});
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let runtime;
  t.after(async()=>{await runtime?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(root,{recursive:true,force:true});});
  runtime=await createRuntime({store,config:{lessonReview:false,dataDir,keyFile,model:'deepseek-flash',discoveredModels:['deepseek-v4-pro'],baseUrl:'http://127.0.0.1:'+server.address().port}});
  const tools=teachingTools({store,teacher,course,run:{id:'now',teacherId:teacher.id,userMessageId:'question',submission}});
  const modelSelection=vision?undefined:{model:'deepseek-v4-pro',effort:'high'};
  await runtime.runTurn({modelSelection,teacher,course,board,submission,messages:[{id:'prior',role:'user',submission:{board:oldBoard}},{id:'question',text:'我上回圈的是哪一步？'}],tools,runId:'now'});
  assert.equal(wire.length,reads.length+1);
  for (const body of wire) {
    assert.equal(body.thinking?.type,'enabled','原生教师每次请求都可以思考，包括调用工具之后');
    assert.equal(body.output_config?.effort,vision?'max':'high');
    assert.equal(body.model,vision?'deepseek-flash':'deepseek-v4-pro');
  }
  const first=JSON.stringify(wire[0]);
  for(const fact of ['f_U(u)=1/(2 sqrt(u))','实测长度','0.7071','0.5000','上一页的第九题','本轮随后订正的式子','addedSinceLastSubmission','1570'])assert.ok(first.includes(fact),fact);
  assert.ok(!first.includes('NOT_A_STUDENT_OBSERVATION'));
  assert.ok(first.includes('different') && first.includes('重建时读数不同'),'截图还原差异应随实际模型请求发送');
  assert.ok(!first.includes('第二步新写入的判断'));
  assert.ok(JSON.stringify(wire[1]).includes('第二步新写入的判断'),'工具之后重新读取当前黑板');
  assert.ok(!first.includes('陈述条件。'.repeat(500)),'长板书只将相关片段送入首轮');
  const imgs=request=>request.messages.flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(part=>part.type==='image');
  assert.deepEqual(wire.map(r=>imgs(r).length),[0,0,0,0,0,0,vision?1:0,vision?1:0]);
  if(vision)assert.match(JSON.stringify(wire[5].messages),/viewportImage[^a-z]+unavailable/);
  assert.match(JSON.stringify(wire.at(-1).messages),/submittedPageId/);
  if(vision){
    const native=imgs(wire.at(-1))[0].source;
    assert.equal(native.type,'base64');assert.equal(native.media_type,'image/png');
    assert.deepEqual(PNG.sync.read(Buffer.from(native.data,'base64')).data,figure.data);
    assert.match(JSON.stringify(wire.at(-1).messages),/原消息 drawing 发送时可见/);
  }
});

test('同名课程老师在真实运行层独立续聊，共享资料和进度，班主任委派回到指定成员', {timeout:45000}, async t => {
  const dir = await mkdtemp(join(tmpdir(),'mindalong-members-'));
  const keyFile = join(dir,'fixture-key');
  await writeFile(keyFile,'sk\x2doffline-fixture-course-tutors',{mode:0o600});
  const queue = [], wire = [];
  const forwarded = '转发验证：把两步写在群里。';
  const model = http.createServer(async (req,res) => {
    if (!req.url.endsWith('/messages')) {
      res.writeHead(200, {'content-type':'application/json'});
      res.end(JSON.stringify({data:[{id:'deepseek-flash'}]}));
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (!body.tools?.length) return respond(res,{text:'课堂'});
    // The native group dispatch can reach its model while the advisor is still
    // consuming the scripted replies, and an injected system context can be last.
    const roomPost = body.messages.filter(message=>message.role==='user').flatMap(message=>
      typeof message.content==='string' ? [message.content] : message.content.map(block=>block.text))
      .findLast(text=>text?.startsWith('[Group chat'));
    const currentRound = roomPost?.split('\n\n').find(section=>section.startsWith('This round so far'));
    if(currentRound?.includes(forwarded)) return respond(res,{text:'群里已收到两步推导。'});
    wire.push(body);
    respond(res, queue.shift() ?? {text:'模型夹具收到未预期的请求'});
  });
  await new Promise(resolve => model.listen(0,'127.0.0.1',resolve));
  const config = {lessonReview:false,port:0, dataDir:join(dir,'data'), mock:false, keyFile, model:'deepseek-flash',
    baseUrl:`http://127.0.0.1:${model.address().port}`, timeoutMs:9000,
    snapshotService:{capture:async (draft,{id})=>({id,pageId:draft.pageId,board:draft.board})}};
  let app, base;
  async function start() {
    app = await createApp(config);
    base = await app.listen();
  }
  t.after(async () => {
    await app?.close();
    model.closeAllConnections();
    await new Promise(resolve => model.close(resolve));
    await rm(dir,{recursive:true,force:true});
  });
  await start();
  async function api(route, input, method = input === undefined ? 'GET' : 'POST') {
    const response = await fetch(base + route,{method,headers:{'content-type':'application/json'},body:JSON.stringify(input)});
    const data = await response.json();
    assert.ok(response.ok,`${method} ${route} ${response.status}: ${data.error ?? ''}`);
    return data;
  }
  async function turn(teacherId,text,replies,options = {}) {
    const from = wire.length;
    queue.push(...replies);
    const {runId} = await api('/api/messages',{teacherId,text,requestId:randomUUID(),...options});
    for (let i=0; i<450; i++) {
      const run = await api('/api/runs/'+runId);
      if (['complete','error','interrupted','cancelled'].includes(run.status)) {
        assert.equal(run.status,'complete',run.error);
        assert.equal(queue.length,0,'脚本中预期的模型调用均应发生');
        assert.equal(wire.length-from,replies.length,'意外的补充调用可能掩盖了工具错误');
        return {run,requests:wire.slice(from)};
      }
      await delay(20);
    }
    assert.fail('课堂请求超时');
  }
  const view = id => api('/api/teachers/'+id);
  const ids = async id => {
    const {teacher} = await view(id);
    assert.ok(teacher.runtimeBotId && teacher.upstreamSessionId);
    return [teacher.runtimeBotId,teacher.upstreamSessionId];
  };
  const {course,teacher:first} = await api('/api/courses',{name:'认知科学讨论课'});
  const {teacher:second} = await api(`/api/courses/${course.id}/teachers`,{description:'陪我拆开实验题的因果假设'});
  assert.equal(first.name,'课程老师');
  assert.equal(second.name,first.name);
  const other = await api('/api/courses',{name:'须与当前聚焦分开的另一门课程'});
  assert.equal(other.teacher.name,first.name);

  const handout = '自编阅读材料中只出现一次的波纹图标记';
  const file = await api('/api/upload',{teacherId:first.id,name:'阅读材料.md',data:Buffer.from(handout).toString('base64')});
  const privateFirst = '我自己在页脚记下了蓝色挂签。';
  const privateSecond = '我试着按扇形顺序来画。';
  const summary = '已确认分辨随机分配与抽样的差异。';
  await turn(first.id,privateFirst,[{text:'先把这份草稿保存在这里。'}]);
  await turn(first.id,'我刚能区分抽样与随机分组，记下来。下次从两者的区别继续。',[
    {tool:'record_learning',input:{summary}},{tool:'course_progress',input:{markdown:summary}},{text:'已把这次进度留在课上。'}]);
  const firstIds = await ids(first.id);

  const privateReview = '复核笔记：零分母处的解释已订正。';
  await app.store.addMessage(second.id,{role:'system',source:{kind:'lesson-review'},text:privateReview});
  const reading = await turn(second.id,privateSecond,[
    {intro:'这份题面应该有三个条件，让我核对。',tool:'read_course_material',input:{fileId:file.id}},{text:'我读过那一份题面了。'}]);
  assert.equal((await view(second.id)).messages.at(-1).text,'这份题面应该有三个条件，让我核对。\n\n我读过那一份题面了。');
  assert.deepEqual(reading.run.evidence.filter(e=>e.status==='assistant_step').map(e=>e.kind),['tool','reply']);
  assert.ok(JSON.stringify(reading.requests[1].messages).includes('应该有三个条件'),'上游过程记录保留工具草稿');
  const secondIds = await ids(second.id);
  assert.notEqual(firstIds[0],secondIds[0]);
  assert.notEqual(firstIds[1],secondIds[1]);
  assert.ok(JSON.stringify(reading.requests[0]).includes(summary));
  assert.ok(!JSON.stringify(reading.requests[0].messages).includes(privateReview));
  assert.ok(!JSON.stringify(reading.requests).includes(privateFirst));
  assert.ok(JSON.stringify(reading.requests[1].messages.at(-1)).includes(handout));
  assert.equal((await view(second.id)).records.find(row=>row.summary===summary).teacherId,first.id);
  queue.push({intro:'临时猜想题中比较了三个量。',tool:'read_course_material',input:{fileId:file.id}},
    {text:'题中实际给出了两个量，',error:'受控的讲解中断'});
  const failed=await api('/api/messages',{teacherId:second.id,text:'请继续核对题面。',requestId:randomUUID()});
  let failure;
  for(let attempt=0;attempt<400;attempt++){
    failure=await api('/api/runs/'+failed.runId);
    if(failure.status==='error')break;
    await delay(20);
  }
  assert.equal(failure.status,'error');
  const interrupted=(await view(second.id)).messages.find(m=>m.id===failure.assistantMessageId);
  assert.equal(interrupted?.status,'interrupted');
  assert.equal(interrupted.text,'临时猜想题中比较了三个量。\n\n题中实际给出了两个量，');
  queue.push({text:'两个量都出现在题面，先把它们区分开。'});
  const retried=await api('/api/runs/'+failed.runId+'/retry',{});
  for(let attempt=0;attempt<400;attempt++){
    if((await api('/api/runs/'+retried.runId)).status==='complete')break;
    await delay(20);
  }
  assert.equal((await view(second.id)).messages.at(-1).text,'两个量都出现在题面，先把它们区分开。');
  await turn(other.teacher.id,'我是另一门课的学生。',[{text:'从这门课的内容开始。'}]);
  assert.notEqual((await ids(other.teacher.id))[0],firstIds[0]);

  const renamed = await api('/api/teachers/'+second.id,{name:'审题搭档'},'PATCH');
  assert.equal(renamed.teacher.name,'审题搭档');
  await app.close();
  await start();
  const resumed = await turn(second.id,'接着我上次的话继续。',[{text:'我们再接着看这份草稿。'}]);
  assert.deepEqual(await ids(second.id),secondIds);
  const history = JSON.stringify(resumed.requests[0].messages);
  assert.ok(history.includes(privateSecond));
  assert.ok(!history.includes(privateFirst));
  const resumedFirst = await turn(first.id,'这边也从上次继续。',[{text:'继续读原稿。'}]);
  assert.deepEqual(await ids(first.id),firstIds);
  assert.ok(JSON.stringify(resumedFirst.requests[0].messages).includes(privateFirst));
  assert.ok(!JSON.stringify(resumedFirst.requests).includes(privateSecond));

  const delegated = await turn('advisor','请刚才陪我审题的老师核对材料。',[
    {tool:'course_teachers',input:{action:'list',courseId:course.id}},
    {tool:'consult_teacher',input:{courseId:course.id,teacherId:second.id,question:'请确认使用的是哪份阅读材料。'}},
    {text:'我确认过本课的阅读材料了。'},
    {text:'审题搭档已处理这次请求。'}],{courseContextId:course.id});
  const context = JSON.stringify(delegated.requests[0]);
  assert.ok(context.includes(course.name));
  assert.ok(!context.includes(other.course.name),'指明一门课时不应注入其他课程的名册或进度');
  const roster = JSON.stringify(delegated.requests[1].messages.at(-1));
  for (const value of [first.id,second.id,'审题搭档','陪我拆开实验题的因果假设']) assert.ok(roster.includes(value),value);
  const advisor = await view('advisor');
  const message = advisor.messages.find(row=>row.id===delegated.run.assistantMessageId);
  const child = (await view(second.id)).messages.find(row=>row.source?.parentRunId===delegated.run.id);
  assert.equal(child?.source?.kind,'delegation');
  assert.ok(!(await view(first.id)).messages.some(row=>row.source?.parentRunId===delegated.run.id));
  const result = await api('/api/runs/'+child.runId);
  assert.equal(result.teacherId,second.id);
  assert.equal(message.courseLinks[0].teacherId,second.id);
  assert.equal(message.courseLinks[0].messageId,result.assistantMessageId);
  assert.deepEqual(await ids(second.id),secondIds);

  const privateMemory='分母的实验暗号是天蓝榛果。';
  const privateProfile='自己的编号用金色纸鸢表示。';
  const teacherApproval='请长期记住这两个个人事项：'+privateMemory;
  await turn(second.id,teacherApproval+privateProfile,[
    {tool:'remember',input:{topic:'分母实验',text:privateMemory}},
    {tool:'remember',input:{text:privateProfile}},{text:'记住了。'}]);
  const memoryDirectory=id=>'/api/courses/'+encodeURIComponent(id)+'/memory';
  const {files:teacherFiles}=await api(memoryDirectory(course.id)+'/files');
  assert.deepEqual([...new Set(teacherFiles.map(file=>file.scope))],[second.id]);
  const personalFiles=teacherFiles.filter(file=>file.scope===second.id);
  assert.ok(personalFiles.every(file=>file.exists && file.ownerName==='审题搭档' && typeof file.revision==='string'));
  const topicFile=personalFiles.find(file=>file.name==='分母实验.md');
  assert.ok((await(await fetch(base+topicFile.url)).text()).includes(privateMemory));
  const permanentFile=personalFiles.find(file=>file.name==='MEMORY.md');
  assert.ok((await(await fetch(base+permanentFile.url)).text()).includes(privateProfile));
  const foreignCourse=topicFile.url.replace(memoryDirectory(course.id),memoryDirectory(other.course.id));
  assert.equal((await fetch(base+foreignCourse)).status,404);
  await turn('advisor','为这两位老师建一个习题讨论群。',[
    {tool:'course_groups',input:{action:'create',courseId:course.id,name:'读题讨论',teacherIds:[first.id,second.id]}},
    {text:'讨论群已经建立。'}],{contextReferences:[{type:'teacher',id:first.id},{type:'teacher',id:second.id}]});
  const group=(await api('/api/state')).groups[0];
  assert.equal(group.name,'读题讨论');
  const groupFile=new URL(topicFile.url,base);
  groupFile.searchParams.set('scope',group.id);
  assert.equal((await fetch(groupFile)).status,404);
  const groupReview='独立复核：对照附录的校正值。';
  await app.store.addMessage(group.id,{role:'system',source:{kind:'lesson-review'},text:groupReview});
  const groupTurn=await turn(group.id,'先请审题搭档看分母。',[{tool:'read_course_material',input:{fileId:file.id}},
    {text:'先确定分母所对应的样本空间。'}],{contextReferences:[{type:'teacher',id:second.id}]});
  assert.ok(!JSON.stringify(groupTurn.requests).includes(privateSecond),'群成员会话不能继承其私聊原话');
  assert.ok(!JSON.stringify(groupTurn.requests[0].messages).includes(groupReview));
  assert.ok(!JSON.stringify(groupTurn.requests).includes(privateReview));
  assert.ok(!JSON.stringify(groupTurn.requests).includes(privateMemory));
  assert.ok(!JSON.stringify(groupTurn.requests).includes(privateProfile));
  assert.ok(groupTurn.requests[0].tools.some(tool=>tool.name==='read_course_material'));
  assert.ok(JSON.stringify(groupTurn.requests[1].messages).includes(handout));
  const groupView=await view(group.id);
  assert.equal(groupView.messages.at(-1).authorTeacherId,second.id);
  assert.equal(groupView.messages.at(-1).text,'先确定分母所对应的样本空间。');
  assert.equal(groupView.messages.at(-1).calculations,undefined);
  assert.ok(groupTurn.requests.every(body=>!(body.tools??[]).some(tool=>tool.name==='check_math')));
  assert.equal(groupView.board,null);
  assert.ok(!(await view(second.id)).messages.some(m=>m.text==='先请审题搭档看分母。'));
  const quoted=await turn('advisor','这组和这位老师的分工是什么？',[{text:'可以从群里刚讨论的分母继续。'}],{contextReferences:[{type:'group',id:group.id},{type:'teacher',id:second.id}]});
  assert.match(JSON.stringify(quoted.requests[0].messages.at(-1)),/样本空间/);
  assert.equal((await view(group.id)).messages.length,groupView.messages.length,'引用群不会向群发送消息');
  const roomId=groupView.teacher.runtimeRoomId;
  await app.close();await start();
  await turn(group.id,'下一步呢？',[{text:'再比较两个事件的交集。'}]);
  const afterRestart=await view(group.id);
  assert.equal(afterRestart.teacher.runtimeRoomId,roomId);
  assert.equal(afterRestart.messages.at(-1).authorTeacherId,first.id);
  await turn('advisor','请把这两步确实发给刚才那个群。',[
    {tool:'course_groups',input:{action:'post',groupId:group.id,text:forwarded,teacherIds:[first.id]}},
    {tool:'course_groups',input:{action:'post',groupId:group.id,text:forwarded,teacherIds:[first.id]}},
    {text:'已发给讨论群。'}],{contextReferences:[{type:'group',id:group.id}]});
  let posted;
  for(let i=0;i<200;i++){
    posted=await view(group.id);
    if(posted.messages.at(-1)?.text==='群里已收到两步推导。')break;
    await delay(20);
  }
  assert.equal(posted.messages.filter(m=>m.text===forwarded&&m.source?.kind==='advisor-post').length,1);
  assert.equal(posted.messages.at(-1).authorTeacherId,first.id);
  assert.equal(posted.messages.at(-1).text,'群里已收到两步推导。');

  // Current personal memory stays private and its owner can update it after restart.
  const personalNote='读书会项目在我的本子上叫银杏。';
  const advisorApproval='请长期记住：'+personalNote;
  const refused=await turn('advisor',advisorApproval,[
    {tool:'remember',input:{text:personalNote}},
    {tool:'recall',input:{scope:secondIds[0],topic:'分母实验'}},
    {text:'已记录个人事项。'}]);
  assert.ok(!JSON.stringify(refused.requests).includes(privateMemory));
  const memories=()=>api('/api/advisor/memory');
  const saved=await memories();
  assert.ok(saved.personal.some(entry=>entry.text===personalNote && entry.source));
  assert.deepEqual(saved.team,[]);
  const denied=await turn(group.id,'这件事只在这个群里用。',[
    {tool:'remember',input:{scope:'共享',text:'不该写入的整组笔记'}},{text:'只留在这个群里。'}]);
  const deniedReceipt=denied.requests.at(-1).messages.flatMap(message=>message.content).findLast(block=>block.type==='tool_result');
  assert.match(JSON.stringify(deniedReceipt),/只有班主任可以修改全队记忆/);
  assert.deepEqual((await memories()).team,[]);
  const priorAnswer='已把课堂上的光照条件写入对话。';
  await turn(other.teacher.id,'这堂课讨论了光照条件。',[{text:priorAnswer}]);
  const sessionId=(await ids(other.teacher.id))[1];
  await app.close();
  await start();
  const recalled=await turn(other.teacher.id,'请从刚才的光照条件继续。',[
    {tool:'recall',input:{query:'读书会'}},{tool:'read_own_chat',input:{query:'光照条件'}},{text:'继续讨论。'}]);
  assert.ok(!JSON.stringify(recalled.requests).includes(personalNote));
  assert.match(JSON.stringify(recalled.requests.at(-1).messages),/光照条件/);
  assert.ok((await view(other.teacher.id)).messages.some(message=>message.text===priorAnswer));
  assert.equal((await ids(other.teacher.id))[1],sessionId);

  const revised='读书会项目的新简称是杉木。';
  const correction='请更正读书会项目名称的记忆：'+revised;
  await turn('advisor',correction,[
    {tool:'remember',input:{text:revised,replace:personalNote}},{text:'已更正。'}]);
  const current=await memories();
  assert.ok(current.personal.some(entry=>entry.text===revised));
  assert.ok(!current.personal.some(entry=>entry.text===personalNote));
  const fresh=await app.store.addCourseTeacher(course.id,{name:'审题搭档'});
  assert.ok(!(await api(memoryDirectory(course.id)+'/files')).files.some(file=>file.scope===fresh.id));

});


test('私聊和群聊切换纯文字模型时仅在该次请求省略历史图片，切回 Flash 可以重读', {timeout:30000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mentory-image-route-'));
  const keyFile=join(dir,'fixture-key');
  await writeFile(keyFile,'offline-image-route',{mode:0o600});
  const wire=[],captionRequests=[];
  const server=http.createServer(async(req,res)=>{
    if(!req.url.endsWith('/messages')){
      res.setHeader('content-type','application/json');
      return res.end(JSON.stringify({data:[{id:'deepseek-flash'},{id:'deepseek-v4-pro'}]}));
    }
    let raw='';for await(const part of req)raw+=part;
    const body=JSON.parse(raw);
    if(body.messages.some(m=>m.content.some(b=>b.type==='text' && b.text.includes('Transcribe all text in this image exactly'))))captionRequests.push(body.model);
    if(body.tools?.some(tool=>tool.name==='read_course_material'))wire.push(body);
    return respond(res,{text:'已收到你的判断。'});
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let app;
  t.after(async()=>{
    await app?.close();
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  });
  app=await createApp({dataDir:join(dir,'classes'),port:0,keyFile,lessonReview:false,model:'deepseek-flash',
    discoveredModels:['deepseek-v4-pro'],baseUrl:'http://127.0.0.1:'+server.address().port,
    snapshotService:{capture:async(draft,{id})=>({board:draft.board,pageId:draft.pageId,id})}});
  const base=await app.listen();
  async function post(route,body){
    const response=await fetch(base+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    const data=await response.json();
    assert.ok(response.ok,data.error);
    return data;
  }
  const {teacher,course}=await app.store.createCourse({name:'平面几何'});
  const peer=await app.store.addCourseTeacher(course.id,{name:'读图老师'});
  const group=await app.store.createGroup(course.id,{name:'同看图',teacherIds:[teacher.id,peer.id]});
  const picture=new PNG({width:16,height:16});
  picture.data.fill(255);picture.data[0]=0;
  const upload=await post('/api/upload',{teacherId:teacher.id,name:'几何图.png',data:PNG.sync.write(picture).toString('base64')});
  async function turn(teacherId,text,model,effort,attachments=[]){
    const start=wire.length;
    const {runId}=await post('/api/messages',{teacherId,text,attachments,modelSelection:{model,effort}});
    for(let i=0;i<300;i++){
      const run=app.store.getRun(runId);
      if(!['capturing','queued','running'].includes(run.status)){
        assert.equal(run.status,'complete',run.error);
        const sent=wire.slice(start);
        assert.ok(sent.length,'该次会话必须真实发送至少一个模型请求');
        for(const body of sent){
          assert.equal(body.model,model);
          assert.equal(body.output_config.effort,effort);
        }
        return sent[0].messages.flatMap(m=>m.content);
      }
      await delay(15);
    }
    assert.fail('未收到这轮回复');
  }
  for(const [id,label] of [[teacher.id,'私聊'],[group.id,'群聊']]){
    const note=label+'里我选的是左下角的黑点。';
    const source=await turn(id,note,'deepseek-flash','max',[upload.id]);
    const original=source.find(block=>block.type==='image');
    assert.ok(original,'Flash 收到真实的图像块');
    const projected=await turn(id,'继续看我上一轮文字里说的位置。','deepseek-v4-pro','low');
    assert.ok(!projected.some(block=>block.type==='image'));
    assert.ok(projected.some(block=>block.type==='text' && block.text.includes('几何图.png') && block.text.includes('image omitted because this model accepts text only')));
    assert.ok(JSON.stringify(projected).includes(note));
    const restored=await turn(id,'请再次查看之前的图。','deepseek-flash','high');
    assert.ok(restored.some(block=>block.type==='image' && JSON.stringify(block.source)===JSON.stringify(original.source)));
    assert.ok(JSON.stringify(restored).includes(note));
    assert.deepEqual(captionRequests,[],'课堂没有向其他模型另行提交图像解说请求');
  }
});
