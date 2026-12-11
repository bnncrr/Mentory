import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {wireFixture} from './fixtures/tutor-wire.mjs';
import {currentToolHistory} from '../server/runtime/tool-access.mjs';

test('记忆沿用原生条目，按实际学生会话隔离老师、课程群和班主任授权', {timeout:90000}, async t=>{
  const fixture=await wireFixture({inProcess:true});
  t.after(async()=>{
    await fixture.close();
    await rm(fixture.directory,{recursive:true,force:true});
  });
  await fixture.start({checkTokens:200000});
  const {api}=fixture;
  const {course,teacher:first}=await api('/api/courses',{name:'推理练习',teacherName:'练习老师'});
  const {teacher:second}=await api('/api/courses/'+course.id+'/teachers',{name:'练习老师'});
  const roomData={teacherIds:[first.id,second.id]};
  const {group:left}=await api('/api/courses/'+course.id+'/groups',{...roomData,name:'周三讨论'});
  const {group:right}=await api('/api/courses/'+course.id+'/groups',{...roomData,name:'周五讨论'});
  const call=(tool,input={})=>({tool,input});
  const say=text=>({text});
  const note='学生偏好先独立尝试解题，再核对答案。';
  const groupNote='每次讨论前各自列出一个值得核实的问题。';
  const teamNote='所有老师以后都用「周学习小结」称呼这份记录。';
  const otherNote='这位老师批改时用方框标出需要订正的位置。';
  const topicNote='补充阅读的主题代号是木桥笔记。';
  const expired='已经过期的讨论日期只用于验证读取范围。';
  const mentions=id=>({contextReferences:[{type:'teacher',id}]});
  const roomMention=mentions(first.id);
  async function send(id,text,steps,extra={}) {
    const start=fixture.calls.length;
    fixture.queue.push(...steps);
    const run=await fixture.finished((await api('/api/messages',{teacherId:id,text,requestId:randomUUID(),...extra})).runId);
    assert.equal(run.status,'complete',run.error);
    const requests=fixture.calls.slice(start);
    assert.equal(requests.length,steps.length);
    assert.equal(fixture.queue.length,0);
    return {run,requests,system:JSON.stringify([requests[0].system,
      ...requests[0].messages.filter(message=>message.role==='system')])};
  }
  const toolResult=turn=>{
    const blocks=turn.requests.at(-1).messages.flatMap(message=>message.content);
    return blocks.findLast(block=>block.type==='tool_result');
  };
  const content=turn=>JSON.stringify(toolResult(turn)?.content);
  const firstSaved=await send(first.id,'记住我不喜欢先看答案。',[call('remember',{text:note}),say('下次也先给你留尝试的时间。')]);
  const native=firstSaved.requests[0].tools.find(tool=>tool.name==='remember').input_schema;
  assert.deepEqual(Object.keys(native.properties).sort(),['always','pin','replace','scope','text','topic','until']);
  assert.deepEqual(native.required,['text']);
  assert.equal(toolResult(firstSaved).is_error,false);
  const same=await send(first.id,'下一次我们怎么开始？',[say('先请你用自己的方法试一试。')]);
  assert.ok(same.system.includes(note));
  const another=await send(second.id,'下一次我们怎么开始？',[call('recall',{query:'独立尝试'}),say('我们可以先定一个学习步骤。')]);
  assert.ok(!another.system.includes(note));
  assert.ok(!content(another).includes(note));

  const mentionOnly='例句里碰巧有“记住”和 remember，这是一项翻译问题。';
  await send(first.id,mentionOnly,[say('这两个词都是表示记忆的动词。')]);
  const firstBot=fixture.app.store.getTeacher(first.id).runtimeBotId;
  const firstFile=join(fixture.dataDir,'harness','bot','memory','bots',firstBot,'MEMORY.md');
  const original=await readFile(firstFile,'utf8');
  assert.ok(!original.includes(mentionOnly));
  assert.ok(original.includes('student-message:'+first.id+':'+firstSaved.run.userMessageId));
  assert.match(original,/added: \d{4}-\d{2}-\d{2}/);
  const removed=await send(first.id,'删掉刚才那条偏好。',[call('forget',{entry:note}),say('那条偏好已删除。')]);
  assert.equal(toolResult(removed).is_error,false);
  assert.ok(!(await readFile(firstFile,'utf8')).includes(note));
  const noLonger=await send(first.id,'我们继续。',[call('recall',{query:'独立尝试'}),say('我们继续。')]);
  assert.ok(!noLonger.system.includes(note));
  assert.ok(!content(noLonger).includes(note));

  const groupSaved=await send(left.id,'以后每次群讨论前先各出一个值得核实的问题。',[
    call('remember',{text:groupNote}),say('这条安排会留给本群。')],roomMention);
  assert.equal(toolResult(groupSaved).is_error,false);
  const inGroup=await send(left.id,'我们接下来怎么讨论？',[call('recall'),say('先各提一个问题。')],roomMention);
  assert.ok(inGroup.system.includes(groupNote));
  assert.ok(content(inGroup).includes(groupNote),content(inGroup));
  const outside=await send(right.id,'我们接下来怎么讨论？',[call('recall'),say('先谈今天的问题。')],roomMention);
  assert.ok(!outside.system.includes(groupNote));
  assert.ok(!content(outside).includes(groupNote));
  const privateTurn=await send(first.id,'我们接下来怎么看问题？',[call('recall',{query:'讨论前'}),say('先从这道题开始。')]);
  assert.ok(!privateTurn.system.includes(groupNote));
  assert.ok(!content(privateTurn).includes(groupNote));
  const refused=await send(left.id,'这是这个组里的习惯。',[
    call('remember',{scope:'共享',text:groupNote}),say('按本群安排来。')],roomMention);
  assert.equal(toolResult(refused).is_error,true);

  const shared=await send('advisor','我希望所有老师随时都知道，我把每周的汇报叫作「周学习小结」。请永久保留这条。',[
    call('remember',{scope:'team',always:true,pin:true,text:teamNote}),say('各位老师都会看到这个称呼。')]);
  assert.equal(toolResult(shared).is_error,false);
  const asOther=await send(second.id,'我跟各科老师约定了什么称呼？',[say('周学习小结。')]);
  assert.ok(asOther.system.includes(teamNote));
  const sharedInRoom=await send(right.id,'这份记录叫什么？',[say('周学习小结。')],roomMention);
  assert.ok(sharedInRoom.system.includes(teamNote));
  assert.ok(!sharedInRoom.system.includes(groupNote));
  const team= (await api('/api/advisor/memory/files')).files.find(file=>file.scope==='team'&&file.name==='MEMORY.md');
  assert.ok(team?.url);
  const sourceUrl=file=>{
    const url=new URL(file.url,'https://fixture.invalid');
    url.pathname=url.pathname.replace(/\/file$/,'/source');
    return url;
  };
  const teamSource=sourceUrl(team);
  teamSource.searchParams.set('source','student-message:advisor:'+shared.run.userMessageId);
  assert.deepEqual(await api(teamSource.pathname+teamSource.search),{teacherId:'advisor',messageId:shared.run.userMessageId});

  const noTarget=await send('advisor','我还没选哪位老师。',[
    call('remember',{scope:second.id,text:otherNote}),say('等你选老师。')]);
  assert.equal(toolResult(noTarget).is_error,true);
  const oneTarget=await send('advisor','请选中的老师以后用方框标订正。',[
    call('remember',{scope:'练习老师',text:otherNote}),say('选中的老师会记住。')],mentions(second.id));
  assert.equal(toolResult(oneTarget).is_error,false);
  assert.ok(!(await send(first.id,'接着改作业。',[say('请给我原答。')])).system.includes(otherNote));
  assert.ok((await send(second.id,'接着改作业。',[say('用方框标出。')])).system.includes(otherNote));
  const {files}=await api('/api/courses/'+course.id+'/memory/files');
  const selectedSource=sourceUrl(files.find(file=>file.scope===second.id&&file.name==='MEMORY.md'));
  selectedSource.searchParams.set('source','student-message:advisor:'+oneTarget.run.userMessageId);
  assert.deepEqual(await api(selectedSource.pathname+selectedSource.search),{teacherId:'advisor',messageId:oneTarget.run.userMessageId});

  await send(first.id,'补充阅读的代号之后还有用。',[
    call('remember',{text:topicNote,topic:'补充阅读'}),say('以后需要时查这一主题。')]);
  const archiveFile=join(fixture.dataDir,'harness','bot','memory','bots',firstBot,'补充阅读.md');
  const archiveBytes=await readFile(archiveFile,'utf8');
  await send(first.id,'这两条早在 2000 年 1 月 1 日到期。',[
    call('remember',{text:expired,until:'2000-01-01'}),
    call('remember',{text:expired+'另见旧主题。',topic:'补充阅读',until:'2000-01-01'}),
    say('到期安排已更新。')]);
  for(const args of [{},{query:'已经过期'},{topic:'补充阅读'}]){
    const recall=await send(first.id,'看看是否仍有有效安排。',[call('recall',args),say('只看有效的安排。')]);
    assert.ok(!recall.system.includes(expired));
    assert.ok(!recall.system.includes(topicNote),'主题全文不应自动进入系统提示');
    assert.ok(!content(recall).includes(expired));
    if(args.topic)assert.ok(content(recall).includes(topicNote));
  }
  const preserved=await readFile(archiveFile,'utf8');
  assert.ok(preserved.includes(expired)&&archiveBytes.includes(topicNote));
});

test('旧会话中的声明使用当前原生记忆工具，移除当前身份不能调用的记忆工具',()=>{
  const current={name:'remember',parameters:{properties:{text:{type:'string'}},required:['text']}};
  const old={name:'remember',parameters:{properties:{confirmationQuote:{type:'string'}},required:['confirmationQuote']},deferLoading:true};
  const nonMemory={name:'todo_write'};
  const input={tools:[current,nonMemory],
    toolHistory:{tools:[old,nonMemory,{name:'forget'}],updates:[{messageId:'first',additions:[old,{name:'recall'}]}]}};
  const history=currentToolHistory(input);
  const expected={...current,deferLoading:true};
  assert.deepEqual(history.tools,[expected,nonMemory]);
  assert.deepEqual(history.updates,[{messageId:'first',additions:[expected]}]);
  assert.ok(old.parameters.required.includes('confirmationQuote'),'旧会话内容保留原样');
});
