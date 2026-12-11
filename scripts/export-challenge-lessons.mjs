// Export only the named, actually run rehearsal classrooms. Workspace files
// stay authoritative; this read-only transcript requires no model connection.
import fs from 'node:fs/promises';
import path from 'node:path';
import {parseArgs} from 'node:util';

const {positionals:[workspace,...teacherIds]}=parseArgs({allowPositionals:true});
if(!workspace||!teacherIds.length)throw Error('用法：node scripts/export-challenge-lessons.mjs 工作区路径 试教老师ID… > 试教.json');
const state=JSON.parse(await fs.readFile(path.join(workspace,'state.json'),'utf8'));
const classrooms=teacherIds.map(teacherId=>{
  const teacher=state.teachers.find(member=>member.id===teacherId);
  const messages=state.messages[teacherId]??[];
  const questions=messages.filter(message=>message.role==='user');
  if(!teacher?.courseId||teacher.role==='group'||!questions.length||questions.some(message=>!message.source?.trial)){
    throw Error(`仅支持只有试教学生发言的私教课堂：${teacherId}`);
  }
  const runs=Object.values(state.runs).filter(run=>run.teacherId===teacherId);
  if(runs.some(run=>run.origin!=='showcase-trial'))throw Error('课堂含有日常对话，终止导出。');
  return {teacher:{id:teacher.id,name:teacher.name,courseId:teacher.courseId},course:state.courses.find(course=>course.id===teacher.courseId).name,
    messages:messages.filter(message=>message.runId).map(({id,runId,role,source,text,createdAt,status,attachments,references})=>({
      id,runId,role,source,text,createdAt,status,
      ...(attachments?.length?{attachments:attachments.map(({id,name,sha256})=>({id,name,sha256}))}:{}),
      ...(references?.length?{references:references.map(({materialId,name,sha256,scope,page,comment})=>({materialId,name,sha256,scope,page,comment}))}:{}),
    })),
    runs:runs.map(({id,retryOf,userMessageId,assistantMessageId,status,error,startedAt,finishedAt,usage,evidence=[]})=>({
      id,retryOf,userMessageId,assistantMessageId,status,error,startedAt,finishedAt,usage,
      requests:evidence.filter(event=>event.status==='request').map(({model,sessionId,nativeImages,tools})=>({model,sessionId,nativeImages,advertisedTools:tools?.length})),
      toolEvents:evidence.filter(event=>event.type==='tool'),
    })),
    board:state.boards[teacherId],
  };
});
process.stdout.write(JSON.stringify({format:1,classrooms},null,2)+'\n');
