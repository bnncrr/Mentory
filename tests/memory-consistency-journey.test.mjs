import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {readFile,rm,writeFile} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {agreementSkeleton} from '../server/agreement-files.mjs';
import {wireFixture} from './fixtures/tutor-wire.mjs';

const call=(tool,input={})=>({tool,input});
const say=text=>({text});

async function classroom(t){
  const fixture=await wireFixture();
  t.after(async()=>{await fixture.close();await rm(fixture.directory,{recursive:true,force:true});});
  await fixture.start({checkTokens:200000});
  const {api}=fixture;
  const {teacher}=await api('/api/courses',{name:'记忆订正',teacherName:'订正老师'});
  const send=async(text,steps)=>{
    const start=fixture.calls.length;
    fixture.queue.push(...steps);
    const run=await fixture.finished((await api('/api/messages',{teacherId:teacher.id,text,requestId:randomUUID()})).runId);
    assert.equal(run.status,'complete',run.error);
    const requests=fixture.calls.slice(start);
    assert.equal(requests.length,steps.length);
    assert.equal(fixture.queue.length,0);
    const blocks=requests.at(-1).messages.flatMap(message=>message.content);
    const toolResult=blocks.findLast(block=>block.type==='tool_result');
    const system=JSON.stringify([requests[0].system,...requests[0].messages.filter(message=>message.role==='system')]);
    return {run,requests,system,toolResult,result:toolResult?JSON.stringify(toolResult.content):''};
  };
  const memoryPath=async()=>{
    const botId=fixture.app.store.getTeacher(teacher.id).runtimeBotId;
    return join(fixture.dataDir,'harness','bot','memory','bots',botId,'MEMORY.md');
  };
  const savedLine=async marker=>{
    const text=await readFile(await memoryPath(),'utf8');
    const line=text.split('\n').find(line=>line.includes(marker));
    assert.ok(line,'记忆文件里应有 '+marker+'\n'+text);
    return line;
  };
  const entryIdOf=line=>{
    const match=/id:\s*([\w-]+)/.exec(line);
    assert.ok(match,'条目应有 id 元数据：'+line);
    return match[1];
  };
  return {fixture,send,memoryPath,savedLine,entryIdOf};
}

test('订正闭环：模糊 replace 命中唯一旧条目，原位更新且下一轮只注入新值',{timeout:120000},async t=>{
  const {send,memoryPath,savedLine,entryIdOf}=await classroom(t);
  const A='学生偏好先独立尝试解题，再核对答案。';
  const B='学生现在希望先看答案，再尝试解题。';
  const saved=await send('记住我不喜欢先看答案。',[call('remember',{text:A}),say('下次也先给你留尝试的时间。')]);
  assert.equal(saved.toolResult.is_error,false);
  const firstLine=await savedLine('先独立尝试解题');
  const idA=entryIdOf(firstLine);
  const seen=await send('下一次我们怎么开始？',[say('先请你用自己的方法试一试。')]);
  assert.ok(seen.system.includes(A));

  const corrected=await send('你记错了，我现在想先看答案。',[
    call('remember',{text:B,replace:'独立尝试解题'}),say('已按你的新想法更新。')]);
  assert.equal(corrected.toolResult.is_error,false,corrected.result);
  const after=await readFile(await memoryPath(),'utf8');
  assert.ok(after.includes(B));
  assert.ok(!after.includes('先独立尝试解题，再核对答案'),'旧条目应被原位替换而不是并存：\n'+after);
  assert.equal(entryIdOf(await savedLine('先看答案')),idA,'订正应保留同一条目的 id');

  const next=await send('下一次我们怎么开始？',[say('先看答案，再带你尝试。')]);
  assert.ok(next.system.includes(B));
  assert.ok(!next.system.includes('先独立尝试解题，再核对答案'),'下一轮注入只含新值不含旧值');
});

test('连续两次纠偏 A→B→C：文件仅剩最新一条，id 全程稳定',{timeout:120000},async t=>{
  const {send,memoryPath,savedLine,entryIdOf}=await classroom(t);
  const A='学生喜欢在周三下午自习。';
  const B='学生喜欢在周四下午自习。';
  const C='学生想改在周五下午自习。';
  await send('我周三下午自习。',[call('remember',{text:A}),say('周三下午自习。')]);
  const idA=entryIdOf(await savedLine('周三下午自习'));
  await send('改一下，我现在周四下午自习。',[call('remember',{text:B,replace:'周三下午自习'}),say('周四下午自习。')]);
  const afterB=await readFile(await memoryPath(),'utf8');
  assert.ok(afterB.includes(B)&&!afterB.includes(A));
  assert.equal(entryIdOf(await savedLine('周四下午自习')),idA);
  await send('又改了，周五下午自习。',[call('remember',{text:C,replace:'周四下午自习'}),say('周五下午自习。')]);
  const afterC=await readFile(await memoryPath(),'utf8');
  assert.ok(afterC.includes(C)&&!afterC.includes(B)&&!afterC.includes(A),'两次订正后只应剩 C：\n'+afterC);
  assert.equal(entryIdOf(await savedLine('周五下午自习')),idA,'两次订正 id 都稳定');
  const next=await send('你现在记得我哪天自习？',[say('周五下午。')]);
  assert.ok(next.system.includes(C));
  assert.ok(!next.system.includes('周三下午自习')&&!next.system.includes('周四下午自习'));
});

test('两条记忆同文后，按第二条 ID 继续订正只改变第二条',{timeout:120000},async t=>{
  const {send,memoryPath,savedLine,entryIdOf}=await classroom(t);
  const remember=async(text,replace)=>{
    const result=await send(text,[call('remember',{text,replace}),say('好。')]);
    assert.equal(result.toolResult.is_error,false,result.result);
  };
  await remember('周三有空');
  await remember('周四有空');
  const first=entryIdOf(await savedLine('周三有空'));
  const second=entryIdOf(await savedLine('周四有空'));
  assert.notEqual(first,second);
  await remember('周三有空',second);
  const same=await readFile(await memoryPath(),'utf8');
  assert.equal(same.match(/周三有空/g)?.length,2);
  await remember('周五有空',second);
  assert.equal(entryIdOf(await savedLine('周三有空')),first);
  assert.equal(entryIdOf(await savedLine('周五有空')),second);
});

test('重复新增幂等，跨主题细化与不同主体的近似表述可并存',{timeout:120000},async t=>{
  const {send,memoryPath}=await classroom(t);
  const add=async(text,topic)=>{
    const result=await send(text,[call('remember',{text,topic}),say('好。')]);
    assert.equal(result.toolResult.is_error,false,result.result);
  };
  await add('周三有空');
  const path=await memoryPath();
  const original=await readFile(path,'utf8');
  await add('周三有空');
  assert.equal(await readFile(path,'utf8'),original);
  await add('周三有空时只接文字','联系');
  await add('我弟周三有空');
  assert.match(await readFile(join(dirname(path),'联系.md'),'utf8'),/周三有空时只接文字/);
  assert.match(await readFile(path,'utf8'),/我弟周三有空/);
  const next=await send('下次怎么联系？',[call('recall',{topic:'联系'}),say('文字。')]);
  assert.match(next.system,/我弟周三有空/);
  assert.match(next.result,/周三有空时只接文字/);
});

test('未命中和多候选订正不写入，新事实可写入',{timeout:120000},async t=>{
  const {send,memoryPath}=await classroom(t);
  const A='学生偏好先独立尝试解题，再核对答案。';
  await send('记住我不喜欢先看答案。',[call('remember',{text:A}),say('先独立尝试。')]);

  const missed=await send('你记错了，我改主意了。',[
    call('remember',{text:'学生想先看答案。',replace:'一条根本不存在的旧记录'}),say('订正失败，稍后处理。')]);
  assert.equal(missed.toolResult.is_error,true);
  assert.ok(missed.result.includes('recall'),missed.result);
  assert.ok(!(await readFile(await memoryPath(),'utf8')).includes('学生想先看答案'),'失配订正不得写入任何内容');

  const ambiguous1='学生周三下午通常有课。';
  const ambiguous2='学生喜欢在周三下午自习。';
  await send('补充两条安排。',[
    call('remember',{text:ambiguous1}),call('remember',{text:ambiguous2}),say('两条都记下了。')]);
  const previous=await readFile(await memoryPath(),'utf8');
  const many=await send('周三下午那条要改。',[call('remember',{text:'学生周三下午没课。',replace:'周三下午'}),say('先不改。')]);
  assert.equal(many.toolResult.is_error,true,'多匹配应被拦截，实际回执：'+many.result);
  for(const entry of [ambiguous1,ambiguous2])assert.ok(many.result.includes(entry),many.result);
  assert.equal(await readFile(await memoryPath(),'utf8'),previous);

  const fresh=await send('顺便记住我每周三做小测。',[call('remember',{text:'学生每周三做一次小测。'}),say('记住了。')]);
  assert.equal(fresh.toolResult.is_error,false,fresh.result);
  assert.ok((await readFile(await memoryPath(),'utf8')).includes('学生每周三做一次小测'),'真正的新事实照常写入');
});

test('单课约定独立修改，转达后的全局约定与老师现行指引同时可见',{timeout:120000},async t=>{
  const fixture=await wireFixture();
  t.after(async()=>{await fixture.close();await rm(fixture.directory,{recursive:true,force:true});});
  await fixture.start({checkTokens:200000});
  const {api}=fixture;
  const {course,teacher}=await api('/api/courses',{name:'记忆订正',teacherName:'订正老师',teachingGuidance:'订正时先让学生自己找错。'});
  const send=async(teacherId,text,steps)=>{
    const start=fixture.calls.length;
    fixture.queue.push(...steps);
    const run=await fixture.finished((await api('/api/messages',{teacherId,text,requestId:randomUUID()})).runId);
    assert.equal(run.status,'complete',run.error);
    const requests=fixture.calls.slice(start);
    assert.equal(requests.length,steps.length);
    assert.equal(fixture.queue.length,0);
    // Exclude older student messages, which also contain the proposed rule.
    const texts=requests[0].messages.flatMap(message=>message.content)
      .map(block=>block.text??block).filter(text=>typeof text==='string');
    const latest=texts.findLast(text=>text.startsWith('Current runtime context.'));
    const instructions=texts.filter(text=>text.startsWith('<system-reminder>'));
    assert.ok(latest);
    return [latest,...instructions].join('\n');
  };
  const guidance='订正时先让学生自己找错。';
  const before=await send(teacher.id,'这节课讲什么？',[say('先看你的练习。')]);
  assert.ok(before.includes(guidance),'首轮请求应注入授课指引：\n'+before.slice(0,4000));
  assert.ok(!before.includes('基于较早的全局约定'),'未改全局约定前不应有过时标注');

  const store=fixture.app.store;
  const globalHash=store.readAgreementFile('global').hash;
  const local=store.readAgreementFile('course',course.id);
  const rule='仅本课调整排版。';
  await store.saveAgreementFile({scope:'course',courseId:course.id,markdown:local.markdown+'\n'+rule+'\n',expectedHash:local.hash});
  assert.equal(store.readAgreementFile('global').hash,globalHash);
  const changed=await send(teacher.id,'继续上课。',[say('好。')]);
  assert.ok(changed.includes(rule));
  assert.ok(changed.includes(guidance));
  assert.ok(!changed.includes('基于较早的全局约定'));

  const globalRule='以后订正时先由老师示范一遍。';
  await send(teacher.id,globalRule,[
    call('forward_student_request',{kind:'global_agreement',quote:globalRule}),
    call('read_agreement',{}),
    call('write_global_agreement',{markdown:agreementSkeleton('global',null,globalRule),sourceQuote:globalRule}),
    say('已更新全局学习约定。'),
    say('班主任已更新，全科都会沿用。')]);
  const after=await send(teacher.id,'接着讲。',[say('好的。')]);
  assert.ok(after.includes(globalRule),'下一轮应注入新全局约定');
  assert.ok(store.readAgreementFile('global').markdown.includes(globalRule));
  assert.ok(after.includes(guidance));

  const current=fixture.app.store.getTeacher(teacher.id).teachingGuidance;
  const refreshedGuidance='订正时老师先示范，再让学生试。';
  await fixture.app.store.setTeacherGuidance(course.id,teacher.id,{teachingGuidance:refreshedGuidance,expected:current});
  const latest=await send(teacher.id,'继续。',[say('好。')]);
  assert.ok(latest.includes(refreshedGuidance),'最新上下文快照应注入新指引：\n'+latest.slice(0,1500));
  assert.ok(!latest.includes('订正时先让学生自己找错。'),'最新快照不应再带旧指引');
});

test('同师并行求导与积分，两个老师的下一轮均可见未完事项与进度',{timeout:120000},async t=>{
  const fixture=await wireFixture();
  t.after(async()=>{await fixture.close();await rm(fixture.directory,{recursive:true,force:true});});
  await fixture.start({checkTokens:200000});
  const {api}=fixture;
  const {course,teacher}=await api('/api/courses',{name:'微积分',teacherName:'课程老师'});
  const {teacher:exerciseTeacher}=await api('/api/courses/'+course.id+'/teachers',{name:'习题老师'});
  const send=async(teacherId,text,steps)=>{
    const start=fixture.calls.length;
    fixture.queue.push(...steps);
    const run=await fixture.finished((await api('/api/messages',{teacherId,text,requestId:randomUUID()})).runId);
    assert.equal(run.status,'complete',run.error);
    const requests=fixture.calls.slice(start);
    assert.equal(requests.length,steps.length);
    assert.equal(fixture.queue.length,0);
    const blocks=requests.at(-1).messages.flatMap(message=>message.content);
    const toolResult=blocks.findLast(block=>block.type==='tool_result');
    return {run,requests,toolResult,result:toolResult?JSON.stringify(toolResult.content):''};
  };
  const OLD_SUMMARY='求导练习';
  const OLD_ATTEMPT='试算求导';
  const OLD_UNRESOLVED='链式法则疑问';
  const OLD_NEXT='复查内层导数';
  const NEW_SUMMARY='积分练习';
  const NEW_NEXT='练习换元';
  const PROGRESS='下次继续换元法';

  const first=await send(teacher.id,'我先试算求导。',[
    call('record_learning',{summary:OLD_SUMMARY,attempt:OLD_ATTEMPT,unresolved:OLD_UNRESOLVED,nextStep:OLD_NEXT}),
    say('我们一步步来。')]);
  assert.equal(first.toolResult.is_error,false,first.result);

  const integral=await send(teacher.id,'我会积分，下次继续换元法。',[
    call('record_learning',{summary:NEW_SUMMARY,attempt:'我会积分',nextStep:NEW_NEXT}),
    call('course_progress',{markdown:PROGRESS}),
    say('好。')]);
  assert.equal(integral.toolResult.is_error,false,integral.result);
  const stored=fixture.app.store.getLearningRecords(course.id);
  assert.equal(stored.length,2,'两次学习记录都保留在过程历史里');
  assert.equal(stored.find(record=>record.summary===OLD_SUMMARY).nextStep,OLD_NEXT,'存储里的旧记录原样保留，不篡改历史');
  assert.equal(stored.find(record=>record.summary===OLD_SUMMARY).unresolved,OLD_UNRESOLVED);

  const verifyCurrent=request=>{
    const snapshot=request.messages.flatMap(message=>message.content)
      .map(block=>block.text??block).findLast(text=>typeof text==='string' && text.includes('Current runtime context.'));
    assert.ok(snapshot?.includes(PROGRESS));
    for(const record of stored){
      assert.ok(snapshot.includes(JSON.stringify(record)),record.summary);
    }
  };

  const nextCourse=await send(teacher.id,'继续吧。',[say('好的。')]);
  verifyCurrent(nextCourse.requests[0]);

  const consult=await send(exerciseTeacher.id,'你好，我们开始吧。',[
    call('learning_history',{}),
    say('好的。')]);
  verifyCurrent(consult.requests[0]);
  assert.ok(consult.result.includes(OLD_NEXT),'learning_history 仍可读到未删减的早期记录：'+consult.result.slice(0,400));
});

test('手工弄乱记忆文件不崩：删文件删目录自动重建，空/畸形主题可读，残缺元数据仍可按原文纠偏',{timeout:180000},async t=>{
  const {send,memoryPath}=await classroom(t);
  const toolResults=request=>request.messages.flatMap(message=>Array.isArray(message.content)?message.content:[])
    .filter(block=>block.type==='tool_result');

  const seeded=await send('记住我喜欢先看例题。',[call('remember',{text:'学生喜欢先看例题。'}),say('好。')]);
  assert.equal(seeded.toolResult.is_error,false,seeded.result);
  assert.ok((await readFile(await memoryPath(),'utf8')).includes('学生喜欢先看例题'));
  const botDir=dirname(await memoryPath());

  // 会话中途删掉 MEMORY.md：下一轮照常写入并重建，再下一轮照常注入
  await rm(await memoryPath(),{force:true});
  const rebuilt=await send('再记一条，我喜欢晚上做题。',[call('remember',{text:'学生喜欢晚上做题。'}),say('好。')]);
  assert.equal(rebuilt.run.status,'complete',rebuilt.run.error);
  assert.equal(rebuilt.toolResult.is_error,false,rebuilt.result);
  assert.ok((await readFile(await memoryPath(),'utf8')).includes('学生喜欢晚上做题'),'删掉后应重建 MEMORY.md 并写入新条目');
  const injected=await send('你还记得吗？',[say('记得。')]);
  assert.ok(injected.system.includes('学生喜欢晚上做题'),'重建后的记忆下一轮应注入');

  // 整个记忆目录被删：同样自动重建
  await rm(botDir,{recursive:true,force:true});
  const recreated=await send('记一下我周日上午有空。',[call('remember',{text:'学生周日上午有空。'}),say('好。')]);
  assert.equal(recreated.run.status,'complete',recreated.run.error);
  assert.equal(recreated.toolResult.is_error,false,recreated.result);
  assert.ok((await readFile(await memoryPath(),'utf8')).includes('学生周日上午有空'));
  const injectedAgain=await send('还记得吗？',[say('记得。')]);
  assert.ok(injectedAgain.system.includes('学生周日上午有空'));

  // 空文件、CRLF 手写行、缺右括号的元数据、BOM 主题文件都能 recall 与注入
  await writeFile(join(botDir,'数学.md'),'','utf8');
  await writeFile(join(botDir,'语文.md'),'# 语文\r\n\r\n手写的说明行没有项目符号\n* 学生作文薄弱 [added: 2026-12-01; id: 77aa\r\n- 学生喜欢古文 [added: 2026-12-02; id: 88bb]\r\n','utf8');
  await writeFile(join(botDir,'英语.md'),'\uFEFF# 英语\n\n- 学生听力较强 [added: 2026-12-03; id: 99cc]\n','utf8');
  const topics=await send('看看我的主题记忆。',[
    call('recall',{topic:'数学'}),call('recall',{topic:'语文'}),call('recall',{topic:'英语'}),say('看过了。')]);
  assert.equal(topics.run.status,'complete',topics.run.error);
  const results=toolResults(topics.requests.at(-1)).slice(-3);
  assert.equal(results.length,3,JSON.stringify(results.map(result=>result.content)));
  for(const result of results)assert.equal(result.is_error,false,JSON.stringify(result.content));
  const [math,chinese,english]=results.map(result=>JSON.stringify(result.content));
  assert.ok(math.includes('(empty)'),'空主题文件应可读且显示为空：'+math);
  assert.ok(chinese.includes('学生作文薄弱')&&chinese.includes('学生喜欢古文'),'畸形手写行不应吞掉可识别条目：'+chinese);
  assert.ok(english.includes('学生听力较强'),'带 BOM 的主题文件应可读：'+english);
  const topicListed=await send('继续。',[say('好。')]);
  for(const title of ['数学','语文','英语'])assert.ok(topicListed.system.includes('[['+title+']]'),'下一轮应列出主题 '+title);

  // 人工把元数据改残（缺右括号）：按原文订正可修复
  await writeFile(await memoryPath(),'# Memory\n\n- 学生喜欢手写笔记整理错题 [added: 2026-12-01; id: aa11\n- 学生每周三做一次小测 [added: 2026-12-02; id: bb22]\n\n## Index\n\n- [[数学]]\n','utf8');
  const fixed=await send('我把笔记习惯改了，改用语音整理错题。',[
    call('remember',{text:'学生改用语音整理错题。',replace:'手写笔记整理错题'}),say('好。')]);
  assert.equal(fixed.toolResult.is_error,false,fixed.result);
  const afterFix=await readFile(await memoryPath(),'utf8');
  assert.ok(afterFix.includes('学生改用语音整理错题'),afterFix);
  assert.ok(!afterFix.includes('手写笔记整理错题'),'旧残缺条目应被原位替换：\n'+afterFix);
  assert.ok(afterFix.includes('学生每周三做一次小测'),'其他条目不受影响');
  const next=await send('我改用干什么整理错题？',[say('语音。')]);
  assert.ok(next.system.includes('学生改用语音整理错题'));
  assert.ok(!next.system.includes('手写笔记整理错题'));
});
