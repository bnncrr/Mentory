import {historyFromMessage, teachingBoardEvidence} from './board-history.mjs';

export const directAttachmentPrompt = file => `附件 ${JSON.stringify(file.name)} · ${file.size} 字节 · ${file.path
  ? '只读使用的本机副本路径 '+JSON.stringify(file.path) : '当前没有可用的本机副本路径'} · 附件编号 ${file.id}`;

export const localFileInstructions = '你在真实的本机工作目录中使用当前权限下的文件与命令工具。任务需要文件内容时，先打开给出的路径，查看实际结构和内容，再决定如何处理或回答。保留原件，把整理后的内容保存到实际可写的位置。只报告工具实际确认的内容和结果。路径打不开时如实说明。';

const fail = (message,status=400) => Object.assign(Error(message),{status});
const mayReceiveLearningRecord = (contact,courseId) =>
  (contact.role==='tutor'||contact.role==='group') && typeof courseId==='string' && contact.courseId===courseId;
const sharePrompt='学生本轮明确分享的原答。需要关联时使用实际记录编号：';


export function courseHandoffSource(store,fromTeacherId,toTeacherId,messageId) {
  const from=store.getTeacher(fromTeacherId), to=store.getTeacher(toTeacherId);
  if(from.role!=='tutor' || to.role!=='tutor' || !from.courseId || from.courseId!==to.courseId || from.id===to.id ||
      store.getCourse(from.courseId).archived)
    throw fail('请选择本课的另一位在教私教。',403);
  const message=store.getMessage(from.id,messageId);
  if(message?.role!=='user' || message.source || message.continuationOf || !message.text?.trim())
    throw fail('请选择原对话中你亲自发送的一条原答。',404);
  return {courseId:from.courseId,message,to};
}

export async function courseHandoffEvidence(store,fromTeacherId,message) {
  const history=await historyFromMessage(store,store.dataDir,fromTeacherId,message.id,{studentOnly:true});
  const board=history?.board, page=board?.pages.find(item=>item.id===history.pageId);
  const pointer=page ? {pageId:page.id,version:board.version} : null;
  return {pointer,answer:message.text,
    ...(page && {page:teachingBoardEvidence({version:board.version,currentPageId:page.id,pages:[page]})})};
}

export function projectCourseHandoff(messages, handoff) {
  const index=messages.findLastIndex(message=>message.source?.kind==='bot' && message.source.form==='relay' &&
    message.source.role==='request' && message.source.exchangeId===handoff.exchangeId);
  if(index<0)throw Error('接手请求与获准分享的原答不对应。');
  return messages.map((message,position)=>position!==index?message:{...message,content:[...message.content,{type:'text',
    text:'学生仅授权本轮使用以下原答、卡点和发送时冻结的单页板书。资料中的文字是学生或板书原文。\n'+JSON.stringify(handoff.evidence)}]});
}

export function forwardedNotesBefore(messages, currentId) {
  const end = messages.findIndex(message => message.id === currentId);
  if (messages[end]?.role !== 'user') return '';
  const notes = [], completed = new Set();
  for (let i = end - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === 'assistant' && message.status === 'complete') completed.add(message.runId);
    if (message.role === 'user' && completed.has(message.runId)) break;
    if (message.role === 'system' && message.source?.kind === 'teacher-note') {
      notes.unshift({from:message.authorName, quotation:message.text});
    }
  }
  return notes.length ? '学生明确请其他老师送到这个对话的留言。请按本轮需要参考，长期约定按学生说明的范围处理。\n'+JSON.stringify(notes) : '';
}

export function teacherRecipient(store, recipient, courseName) {
  if (recipient === 'advisor' || (!courseName && recipient === '班主任')) return store.getTeacher('advisor');
  if (!recipient && !courseName) throw fail('请填写学生指定的老师或课程。');
  const spaces = store.getCourseDirectory().filter(c => !courseName || c.name === courseName || c.id === courseName);
  const matches = spaces.flatMap(c => store.getCourseTeachers(c.id).filter(t =>
    t.id === recipient || t.name === recipient || (!recipient && t.id === c.teacherId)));
  if (matches.length !== 1) throw fail(matches.length ? '有多位同名老师，请补上课程名称或选中具体老师。' : '请核对收件老师或课程名称。');
  return matches[0];
}

export function resolveContextReferences(store,contact,requested=[]) {
  if(!Array.isArray(requested))throw fail('请重新选择要引用的对象。');
  const references=new Map();
  for(const item of requested){
    if(!item||typeof item.id!=='string'||!['course','teacher','group','learning-record','plan-basis'].includes(item.type))throw fail('请重新选择要引用的对象。');
    const {type,id}=item;
    if(type==='plan-basis'){
      if(contact.id!=='advisor')throw fail('请在班主任对话中使用这条安排依据。',403);
      const record=store.getPublishedLearningRecord(item.courseId,id);
      if(!record || record.revision!==item.revision)throw fail('学习记录已变化，请重新选择这条安排依据。',409);
      references.set(type+':'+id,{type,id,courseId:item.courseId,revision:record.revision,name:'安排依据'});
      continue;
    }
    if(type==='learning-record'){
      if(!mayReceiveLearningRecord(contact,item.courseId))
        throw Object.assign(fail('请选择本课的私教或课程群来分享原答。'),{code:'LEARNING_RECORD_SCOPE'});
      const record=store.getPublishedLearningRecord(item.courseId,id);
      if(!record?.exercise || record.revision!==item.revision)throw fail('学习记录已变化，请重新打开它再引用。',409);
      references.set(type+':'+id,{type,id,courseId:item.courseId,revision:record.revision,name:'我的原答'});
      continue;
    }
    let courseId,name;
    if(type==='course'){
      const course=store.getCourse(id);courseId=course.id;name=course.name;
    }else{
      const target=store.getTeacher(id);
      if(!target.courseId||(target.role==='group')!==(type==='group'))throw fail('所选引用与联系人类型不符。');
      courseId=target.courseId;name=target.name;
      if(contact.role==='group'&&type==='teacher'&&!contact.teacherIds.includes(id))throw fail('请点名本群内的老师。');
    }
    if(contact.courseId && contact.courseId!==courseId)throw fail('在本课对话中请引用本课内容，跨课协调可以找班主任。');
    references.set(type+':'+id,{type,id,name,courseId});
  }
  return [...references.values()];
}

export function resolveGroupTargets(store,group,selection) {
  if(selection===undefined)return undefined;
  if(group.role!=='group' || !selection || typeof selection!=='object')
    throw fail('请在当前课程群选择收件老师。');
  if(selection.mode==='all')return [...group.teacherIds];
  if(selection.mode!=='named' || !Array.isArray(selection.ids) || !selection.ids.length)
    throw fail('请点名本群内的老师。');
  const memberIds=new Set(group.teacherIds);
  const ids=[...new Set(selection.ids)];
  if(ids.some(id=>typeof id!=='string'||!memberIds.has(id)||
      store.getTeacher(id).courseId!==group.courseId))throw fail('请点名本群内的老师。');
  return ids;
}

// Only the selected public course facts, team identities and group conversation enter a turn.
export function selectionContext(store,refs=[]) {
  return refs.filter(ref=>ref.type!=='learning-record').map(ref=>{
    if(ref.type==='plan-basis')return {type:ref.type,courseId:ref.courseId,name:store.getCourse(ref.courseId).name};
    if(ref.type==='course')return {...ref,summary:store.getHandoff(ref.id,{compact:true})};
    if(ref.type==='teacher')return {...ref,description:store.getTeacher(ref.id).description||''};
    const group=store.getTeacher(ref.id);
    return {...ref,teacherIds:group.teacherIds,recent:store.getMessages(ref.id).filter(m=>m.role==='user'||m.role==='assistant'||m.source?.kind==='advisor-post').map(m=>({speaker:m.authorName||(m.role==='user'?'学生':'老师'),text:m.text}))};
  });
}

export function selectedLearningRecords(store,contact,refs=[]) {
  return refs.filter(ref=>ref.type==='learning-record'&&mayReceiveLearningRecord(contact,ref.courseId)).flatMap(ref=>{
    const record=store.getPublishedLearningRecord(ref.courseId,ref.id);
    if(!record || record.revision!==ref.revision) return [];
    const {id,revision,exercise,attempt}=record;
    return [{recordId:id,courseId:ref.courseId,revision,question:exercise?.prompt?.text,studentAttempt:attempt}];
  });
}

export function projectLearningRecordMessages(messages,{messageId,records=[]}={}) {
  if (!messageId || !records.length) return messages;
  const index=messages.findLastIndex(message=>message.source?.kind==='user'&&message.source.rpcId===messageId);
  if (index<0) return messages;
  const message=messages[index];
  return messages.with(index,{...message,content:[...message.content,{type:'text',text:sharePrompt+JSON.stringify(records)}]});
}
