import {createHash} from 'node:crypto';

// Derived display fields (such as the showcase label) do not change the revision.
export const learningOrigin = record => record?.originRunId;
export function learningRevision(record) {
  const {id,teacherId,messageId,originRunId,summary,attempt,hints,unresolved,nextStep,sources,exercise}=record;
  // The empty positions are part of the digest already used by current citations.
  const values=[id,teacherId,messageId,originRunId,summary,null,null,attempt,hints,unresolved,nextStep,sources];
  if(exercise)values.push(exercise);
  return createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0,24);
}

function originOfPublishedRun(runs,run){
  const seen=new Set([run.id]);
  let current=run;
  while(current.retryOf){
    const parent=runs[current.retryOf];
    if(!parent || seen.has(parent.id) || parent.teacherId!==run.teacherId ||
        parent.userMessageId!==run.userMessageId || parent.continuation || parent.delegation)return;
    seen.add(parent.id);
    current=parent;
  }
  return current.id;
}

function completedReplies(state,teacherIds) {
  const replies=new Map();
  for(const teacherId of teacherIds){
    for(const reply of state.messages?.[teacherId]||[]){
      if(reply.role!=='assistant'||reply.status!=='complete'||reply.continuationOf||!reply.text?.trim())continue;
      const run=state.runs?.[reply.runId];
      if(run?.status!=='complete'||run.teacherId!==teacherId||run.assistantMessageId!==reply.id||
          run.continuation||run.delegation)continue;
      const origin=originOfPublishedRun(state.runs,run);
      if(origin)replies.set(origin,reply);
    }
  }
  return replies;
}

export function pendingLearningRecord(state,record,replies) {
  if(!record)return false;
  const origin=learningOrigin(record);
  if(!origin)return false;
  const run=state.runs?.[origin];
  if(!run)return false;
  if(run.teacherId!==record.teacherId||run.userMessageId!==record.messageId)return true;
  return !(replies??completedReplies(state,new Set([record.teacherId]))).has(origin);
}

export function courseRecords(state, course) {
  const demoByTeacher = new Map();
  const records=state.learningRecords?.[course.id] || [];
  const replies=completedReplies(state,new Set(records.map(record=>record.teacherId??course.teacherId)));
  return records.filter(record=>!pendingLearningRecord(state,record,replies)).map(record => {
    if (!record.messageId) return record;
    const teacherId = record.teacherId || course.teacherId;
    if (!record.teacherId) record = {...record, teacherId};
    if (record.showcase) return record;
    if (!demoByTeacher.has(teacherId)) {
      demoByTeacher.set(teacherId, new Set((state.messages?.[teacherId] || []).filter(message => message.source?.kind === 'showcase-student').map(message => message.id)));
    }
    return demoByTeacher.get(teacherId).has(record.messageId) ? {...record, showcase:true} : record;
  });
}

export function publishedLearningRecord(state,course,recordId) {
  const record=courseRecords(state,course).find(item=>item.id===recordId && item.kind!=='position' && !item.showcase);
  if (!record?.messageId || !record.teacherId) return;
  const original=state.messages?.[record.teacherId]?.find(message=>message.id===record.messageId);
  if (original?.role!=='user' || ['delegation','showcase-student'].includes(original.source?.kind)) return;
  return {...publicLearningRecord(record,state),revision:learningRevision(record)};
}

export function learningRecordsForTeacher(records,teacherId) {
  return records.map(record=>{
    if (!record.exercise || record.teacherId===teacherId) return record;
    const {id,teacherId:author,revision,createdAt}=record;
    return {id,teacherId:author,revision,createdAt,exerciseId:record.exercise.id};
  });
}

const exerciseHash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,24);
const blockText = block => block?.markdown ?? block?.html ?? '';
const exerciseOrder = state => state.exerciseOrder=(state.exerciseOrder ?? 0)+1;
const statementOn = page => page?.blocks?.find(block=>block.boardRole==='statement' && block.placedBy==='teacher');
const exerciseId = (teacherId,page,block) => 'exercise-'+exerciseHash([teacherId,page.id,block.id]);

function appendExerciseEvent(state,exercise,event) {
  const revision=exerciseHash(event.text);
  const id='publication-'+exerciseHash([exercise.id,event.messageId,event.blockId,revision]);
  if (exercise.publications.some(publication=>publication.id===id)) return;
  exercise.publications.push({...event,id,revision,order:exerciseOrder(state)});
}

export function publishExerciseBoard(state,teacher,run,board,written,origin) {
  if (!teacher.courseId || teacher.role!=='tutor' || run.delegation || run.continuation) return;
  const pages=new Map(board.pages.map(page=>[page.id,page]));
  for (const {pageId,blockId} of written) {
    const page=pages.get(pageId), statement=statementOn(page);
    const block=page?.blocks.find(block=>block.id===blockId && block.placedBy==='teacher');
    if (!statement || !block) continue;
    const id=exerciseId(teacher.id,page,statement);
    let exercise=state.exercises?.[id];
    if (!exercise && block.id===statement.id) {
      exercise={id,courseId:teacher.courseId,teacherId:teacher.id,pageId,statementBlockId:statement.id,
        publications:[],...(origin && {variantOf:origin})};
      (state.exercises ??= {})[id]=exercise;
    }
    if (!exercise) continue;
    appendExerciseEvent(state,exercise,{runId:run.id,pageId,blockId,version:board.version,text:blockText(block)});
  }
}

export function freezeExercise(state,teacherId,message,pageId) {
  if (message.role!=='user' || message.source?.kind==='delegation') return;
  const page=state.boards[teacherId]?.pages.find(page=>page.id===pageId), statement=statementOn(page);
  if (!statement) return;
  const exercise=state.exercises?.[exerciseId(teacherId,page,statement)];
  const prompt=exercise?.publications?.findLast(item=>item.blockId===exercise.statementBlockId);
  if (prompt?.revision!==exerciseHash(blockText(statement))) return;
  message.exercise={id:exercise.id,promptId:prompt.id,order:exerciseOrder(state)};
}

function inheritedOpening(state,run,student,exercises) {
  if (!run.retryOf || student?.role!=='user' || !student.runId ||
      (student.source?.kind && student.source.kind!=='user')) return;
  const ancestors=new Set();
  let previous=run;
  while (previous.retryOf) {
    const id=previous.retryOf;
    const parent=state.runs[id];
    if (id===run.id || ancestors.has(id) || parent?.id!==id ||
        parent.teacherId!==run.teacherId || parent.userMessageId!==student.id ||
        parent.delegation || parent.continuation || !recoverableLesson(parent)) return;
    ancestors.add(id);
    previous=parent;
  }
  if (previous.id!==student.runId) return;
  const board=state.boards[run.teacherId];
  const openings=[];
  for (const exercise of exercises) {
    const publication=exercise.publications.findLast(item=>item.blockId===exercise.statementBlockId);
    if (!ancestors.has(publication?.runId)) continue;
    const block=statementOn(board?.pages.find(page=>page.id===exercise.pageId));
    if (block?.id===publication.blockId && exerciseHash(blockText(block))===publication.revision)
      openings.push({exercise,publication});
  }
  if (openings.length===1) return openings[0];
}

export function linkExerciseReply(state,teacherId,reply) {
  if (reply?.role!=='assistant' || reply.status!=='complete' || !reply.text?.trim() || reply.continuationOf) return;
  const run=state.runs[reply.runId];
  if (!run || run.teacherId!==teacherId || run.delegation || run.continuation || run.assistantMessageId!==reply.id) return;
  const student=state.messages[teacherId]?.find(message=>message.id===run.userMessageId);
  if(student?.role!=='user')return;
  const exercises=Object.values(state.exercises??{}).filter(exercise=>exercise.teacherId===teacherId);
  const opened=exercises.filter(exercise=>exercise.publications.some(item=>item.blockId===exercise.statementBlockId && item.runId===run.id));
  const inherited=opened.length===0 && inheritedOpening(state,run,student,exercises);
  const answerTo=exercises.find(exercise=>exercise.id===student.exercise?.id);
  const relevant=new Set([...opened,...(inherited?[inherited.exercise]:[]),...(answerTo?[answerTo]:[])]);
  if(relevant.size){
    reply.exerciseSources=[...relevant].map(exercise=>({id:exercise.id,order:exerciseOrder(state)}));
  }
}

export function exerciseSources(state,courseId,teacherId,message) {
  const source=message?.exercise;
  const exercise=source && state.exercises?.[source.id];
  const prompt=exercise?.publications?.find(item=>item.id===source.promptId && item.order<source.order);
  if (!prompt || exercise.courseId!==courseId || exercise.teacherId!==teacherId)return;
  const messages=state.messages[teacherId]||[];
  const newEvents=messages.flatMap(reply=>(reply.exerciseSources||[]).filter(link=>link.id===exercise.id).map(link=>({
    id:'publication-'+exerciseHash([exercise.id,reply.id]),messageId:reply.id,runId:reply.runId,
    text:reply.text,revision:exerciseHash(reply.text),order:link.order,
  })));
  const priorPublications=[...exercise.publications,...newEvents].filter(item=>item.order>prompt.order && item.order<source.order)
    .sort((first,second)=>first.order-second.order);
  const completed=message.runId && completedReplies(state,new Set([teacherId])).get(message.runId);
  const reply=newEvents.find(item=>item.messageId===completed?.id);
  return publicExercise({id:exercise.id,order:source.order,prompt,priorPublications,variantOf:exercise.variantOf,reply});
}

function publicExercise(exercise) {
  const {priorPublications,prompt,reply,variantOf,id,order}=exercise;
  const source=event=>{
    if(!event)return;
    const {id,blockId,pageId,messageId,runId,version,text,revision,order}=event;
    return {id,blockId,pageId,messageId,runId,version,text,revision,order};
  };
  return {id,order,prompt:source(prompt),priorPublications:priorPublications.map(source),
    ...(variantOf && {variantOf}),...(reply && {reply:source(reply)})};
}

const publicRecordFields=['id','kind','text','title','teacherId','messageId','originRunId','summary','attempt',
  'hints','unresolved','nextStep','sources','createdAt','showcase','boardVersion','submissionId','submissionUrl'];
export function publicLearningRecord(record,state) {
  const {exercise}=record;
  const value=Object.fromEntries(publicRecordFields.filter(key=>Object.hasOwn(record,key)).map(key=>[key,record[key]]));
  const view=exercise?.promptId
    ? exerciseSources(state,exercise.courseId,value.teacherId,state.messages[value.teacherId]?.find(message=>message.id===value.messageId))
    : undefined;
  return {...value,...(view && {exercise:view}),
    ...((exercise || value.messageId) && {revision:learningRevision(record)})};
}

export function recoverableLesson(run) {
  return Boolean(run && ['error','cancelled','interrupted'].includes(run.status));
}

// Rebuild from original chat messages. Never infer a skill or a grade from a reply.
export function recentClassroomExchanges(state, course, teacherId = course.teacherId, since) {
  const messages = state.messages[teacherId] || [];
  const byId = new Map(messages.map(message => [message.id, message]));
  const recorded=new Set(courseRecords(state,course).filter(record=>(record.teacherId||course.teacherId)===teacherId).map(record=>record.messageId));
  const seen = new Set();
  const result = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const reply = messages[i];
    if (reply.role !== 'assistant' || reply.status !== 'complete') continue;
    const run = state.runs[reply.runId];
    if (!run || run.status !== 'complete' || run.delegation || run.continuation || run.teacherId !== teacherId || reply.id !== run.assistantMessageId) continue;
    const student = byId.get(run.userMessageId);
    if (student?.role !== 'user' || student.source?.kind === 'delegation' || seen.has(student.id) || since && !(Date.parse(student.createdAt)>=since)) continue;
    seen.add(student.id);
    if (!recorded.has(student.id)) result.push({ messageId: student.id, student: student.text, teacher: reply.text, replyMessageId:reply.id, ...(student.source?.kind === 'showcase-student' ? {showcase:true} : {}), ...(student.submission?.id ? { submissionId: student.submission.id } : {}) });
  }
  return result.reverse();
}

// A prompt gets a bounded view of complete turns; a cursor survives newer
// messages arriving because it points to a real student message.
export function classroomExchangePage(exchanges,{beforeMessageId,chars=12000,prompt=false}={}) {
  const end=beforeMessageId===undefined?exchanges.length:exchanges.findIndex(row=>row.messageId===beforeMessageId);
  if(end<0)throw Error('找不到该课堂历史位置，请重新读取。');
  const page=[];
  let remaining=chars;
  for(let index=end-1;index>=0;index--){
    const entry=exchanges[index],length=JSON.stringify(entry).length;
    if(page.length && length>remaining)break;
    page.push(prompt&&length>remaining?{messageId:entry.messageId,replyMessageId:entry.replyMessageId,
      note:'此轮较长，可用 learning_history 续读原话。'}:entry);
    remaining-=length;
  }
  return {exchanges:page.reverse(),total:exchanges.length,
    ...(end>page.length && {nextBeforeMessageId:page[0].messageId})};
}

export function courseProgress(records = []) {
  const saved=records.findLast(record=>record.kind==='position');
  return saved ? {markdown:saved.text} : undefined;
}

export function learningSourcesMarkdown(sources, materials, markdownPath) {
  const entries = Array.isArray(sources) ? sources : sources ? [sources] : [];
  return entries.filter(Boolean).map(source => {
    const ref = typeof source === 'string' ? {name:source} : source;
    const id = ref.materialId || ref.fileId || ref.id;
    const name = ref.name || ref.title || ref.fileName || ref.materialName || ref.path;
    const url = ref.url || ref.href || ref.sourceUrl;
    const identified = Boolean(id || url);
    const file = materials.find(item => item.id === id || (url && item.url === url) || (!identified && item.id === name))
      || (!identified && materials.find(item => item.name === name && materials.filter(other => other.name === name).length === 1));
    const pages = [ref.page ?? ref.pageNumber ?? ref.pages].flat().filter(value => Number.isSafeInteger(Number(value)) && Number(value)>0);
    const title = String(file?.name || name || id || '课程材料').replace(/\s+/g,' ').replace(/[\\\[\]*_`]/g,'\\$&');
    const label = title + (pages.length ? ' · 第 ' + pages.join('、') + ' 页' : '');
    if (id && !file) return label;
    const href = file?.relativePath ? markdownPath(file.relativePath) : String(file?.url || url || '');
    if (!file?.relativePath && !/^(?:\/files\/|https?:\/\/)/i.test(href)) return label;
    const target = href.replace(/[\s()<>#]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
    const link = page => '[' + title + (page ? ' · 第 ' + page + ' 页' : '') + ']('
      + (/\.pdf(?:$|[?#])/i.test(target) && page ? target.split('#')[0] + '#page=' + Number(page) : target) + ')';
    return (pages.length ? pages.map(link) : [link()]).join('；');
  }).join('；');
}

export function positionEntry(text, createdAt, id) {
  return { id, kind: 'position', text, createdAt };
}
