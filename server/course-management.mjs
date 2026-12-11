import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {readClassroomArtifact} from './classroom-artifact.mjs';
import {localProjectRef} from './classroom-project.mjs';
import {acquireNativeSessionLock} from './data-lock.mjs';

export const managementError=(message,status=400)=>Object.assign(new Error(message),{status});
const absent=error=>error.code==='ENOENT'?null:Promise.reject(error);

export function managementName(value,max,label) {
  const name=typeof value==='string'?value.trim():'';
  if(!name||name.length>max||/[\u0000-\u001f\u007f]/u.test(name))
    throw managementError(label+'应为 1 至 '+max+' 字。');
  return name;
}

export function rosterChange(state,courseId,groupId,input) {
  const course=state.courses.find(entry=>entry.id===courseId);
  const group=state.groups.find(entry=>entry.id===groupId&&entry.courseId===courseId);
  if(!group||!course)throw managementError('找不到这门课的课程群。',404);
  const teacherIds=Array.isArray(input.teacherIds)?[...new Set(input.teacherIds)]:[];
  if(teacherIds.length<2||teacherIds.some(id=>!state.teachers.some(teacher=>teacher.id===id&&teacher.courseId===courseId&&teacher.role==='tutor')))
    throw managementError('请选择至少两位不同的本课老师。');
  return {course,group,teacherIds,name:managementName(input.name,80,'群名')};
}

export function removalSelection(state,kind,courseId,id,confirmName) {
  const course=state.courses.find(entry=>entry.id===courseId);
  if(!course)throw managementError('找不到这门课。',404);
  const teachers=state.teachers.filter(entry=>entry.courseId===courseId);
  const groups=state.groups.filter(entry=>entry.courseId===courseId);
  const target=kind==='course'?course:kind==='teacher'?teachers.find(entry=>entry.id===id):groups.find(entry=>entry.id===id);
  if(!target)throw managementError('找不到要删除的对象。',404);
  if(confirmName!==target.name)throw managementError('请输入完全一致的名称后再确认。');
  if(kind==='teacher'){
    if(teachers.length<2)throw managementError('每门课至少需要保留一位课程老师。');
    const blocking=groups.filter(group=>group.teacherIds.includes(id)&&group.teacherIds.filter(member=>member!==id).length<2);
    if(blocking.length)throw managementError('请先在以下课程群调整成员：'+blocking.map(group=>group.name).join('、')+'。',409);
  }
  return {course,target,teachers:kind==='course'?teachers:kind==='teacher'?[target]:[],
    groups:kind==='course'?groups:kind==='group'?[target]:[]};
}

export function removeCourseRecords(draft,scope,kind,{teachingFiles,native,projectFiles=[]}) {
  const removed=new Set([...scope.teachers,...scope.groups].map(entry=>entry.id));
  const courseId=scope.course.id, full=kind==='course';
  const runs=Object.values(draft.runs).filter(run=>removed.has(run.teacherId) ||
    removed.has(run.delegation?.fromTeacherId));
  const runIds=new Set(runs.map(run=>run.id));
  const files=[...teachingFiles,...projectFiles];
  const videos=draft.videoClassrooms;
  const removeVideoJobs=shouldRemove=>{
    const removedJobs=Object.values(videos?.jobs??{}).filter(shouldRemove);
    const jobIds=new Set(removedJobs.map(job=>job.id));
    for(const job of removedJobs)delete videos.jobs[job.id];
    for(const [workId,work] of Object.entries(videos?.work??{})){
      if(!jobIds.has(work.owner))continue;
      files.push(path.join('.classroom-work',workId));
      delete videos.work[workId];
    }
  };
  draft.teachers=draft.teachers.filter(entry=>!removed.has(entry.id));
  draft.groups=draft.groups.filter(entry=>!removed.has(entry.id));
  for(const group of draft.groups){
    if(group.courseId!==courseId)continue;
    group.teacherIds=group.teacherIds.filter(id=>!removed.has(id));
    if(removed.has(group.leaderId))group.leaderId=group.teacherIds[0];
  }
  for(const id of removed){
    delete draft.messages[id];
    delete draft.boards[id];
  }
  for(const run of runs)delete draft.runs[run.id];
  if(full){
    draft.courses=draft.courses.filter(entry=>entry.id!==courseId);
    draft.advisorFiles=draft.advisorFiles.filter(file=>file.locationCourseId!==courseId);
    delete draft.learningRecords[courseId];
    if(draft.materialTrash){
      delete draft.materialTrash[courseId];
      if(draft.materialTrash.advisor)draft.materialTrash.advisor=draft.materialTrash.advisor.filter(file=>file.locationCourseId!==courseId);
    }
    for(const item of draft.plan?.items??[])if(item.courseId===courseId){
      delete item.courseId;
      item.courseLabel=scope.course.name;
    }
    const rooms=new Set(Object.values(draft.videoClassrooms?.rooms??{}).filter(room=>room.courseId===courseId).map(room=>room.id));
    for(const roomId of rooms)delete draft.videoClassrooms.rooms[roomId];
    removeVideoJobs(job=>job.courseId===courseId || rooms.has(job.classroomId));
    for(const [id,work] of Object.entries(draft.videoClassrooms?.work??{}))if(work.courseId===courseId || rooms.has(work.classroomId)){
      files.push(path.join('.classroom-work',id));
      delete draft.videoClassrooms.work[id];
    }
  }else if(kind==='teacher'){
    if(removed.has(scope.course.teacherId))
      scope.course.teacherId=draft.teachers.find(teacher=>teacher.courseId===courseId).id;
    scope.course.updatedAt=new Date().toISOString();
    if(draft.learningRecords[courseId])draft.learningRecords[courseId]=draft.learningRecords[courseId].filter(record=>!removed.has(record.teacherId));
    const authored=Object.values(videos?.rooms??{}).filter(room=>room.courseId===courseId&&removed.has(room.teacherId));
    const authoredIds=new Set(authored.map(room=>room.id));
    for(const room of authored)if(!room.artifact)delete videos.rooms[room.id];
    removeVideoJobs(job=>authoredIds.has(job.classroomId)&&job.status!=='published');
  }
  for(const [key,entry] of Object.entries(draft.operations)){
    if(removed.has(entry.teacherId)||removed.has(entry.groupId)||removed.has(entry.id)||runIds.has(entry.runId)||
      full&&(entry.courseId===courseId||['archive','group','add-teacher'].some(prefix=>key.startsWith(prefix+':'+courseId+':'))))
      delete draft.operations[key];
  }
  const retained=JSON.stringify(draft);
  for(const run of runs)if(!retained.includes(JSON.stringify(run.id)))
    for(const extension of ['.json','.png'])files.push(path.join('submissions',run.id+extension));
  const key=randomUUID();
  (draft.pendingCourseRemovals??={})[key]={key,files:[...new Set(files)],native};
  return {key,courseId,teacherId:full?null:scope.course.teacherId};
}

function descendant(root,relative) {
  const filename=path.resolve(root,relative);
  if(path.isAbsolute(relative)||!filename.startsWith(root+path.sep))
    throw managementError('无法确认要清理的文件属于当前学习空间。',409);
  return filename;
}

async function safeParent(root,filename) {
  const parent=path.dirname(filename);
  const resolved=await fs.realpath(parent).catch(absent);
  if(resolved===null)return false;
  if(parent!==resolved || !(parent===root||parent.startsWith(root+path.sep)))
    throw managementError('无法确认要清理的目录属于当前学习空间。',409);
  return true;
}

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const nativeRoot=path.join('harness','bot');
const nativeMemory=path.join(nativeRoot,'memory');
const opaqueId=id=>id.length<=128?id:createHash('sha256').update(id).digest('hex').slice(0,32);

export async function courseProjectFilePlan(dataDir,state,courseId,workspaceId){
  const files=[];
  for(const room of Object.values(state.videoClassrooms?.rooms??{})){
    if(room.courseId!==courseId||!room.artifact)continue;
    for(const {artifactId,version} of [...(room.versions??[]),room.artifact]){
      const scoped=['video',courseId,room.id,artifactId,version], learner=['video',workspaceId,courseId,room.id,artifactId,version];
      const archive=await readClassroomArtifact(dataDir,room,new URLSearchParams({artifactId,version}),undefined,room.id);
      files.push(path.join('classroom-quizzes','learner',hash(learner)+'.json'));
      const installedId='mentory-local-'+localProjectRef.id;
      for(const sceneId of [installedId,...archive.scenes.filter(scene=>scene.type==='pbl').map(scene=>scene.id)]){
        files.push(path.join('classroom-projects',hash([...scoped,sceneId,localProjectRef]).slice(0,32)+'.json'));
        files.push(path.join('classroom-projects','learner',hash([...learner,sceneId])+'.json'));
      }
    }
  }
  return files;
}

async function nativeIndexes(root,native){
  if(!native?.ids.length)return;
  const {DatabaseSync}=await import('node:sqlite');
  for(const [name,allowed] of [['chat-index',['lines','marks']],['usage',['calls','marks','owners','kinds']]]){
    const file=descendant(root,path.join(nativeRoot,name+'.sqlite'));
    if(!await safeParent(root,file))continue;
    const status=await fs.lstat(file).catch(absent);
    if(!status)continue;
    if(!status.isFile()||status.nlink!==1)throw managementError('无法确认原生索引归属。',409);
    const db=new DatabaseSync(file);
    try{
      const tables=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>row.name));
      db.exec('PRAGMA secure_delete=ON; BEGIN IMMEDIATE');
      for(const table of allowed.filter(table=>tables.has(table))){
        const remove=db.prepare('DELETE FROM '+table+' WHERE session=?');
        for(const id of native.ids)remove.run(id);
      }
      db.exec('COMMIT; PRAGMA wal_checkpoint(TRUNCATE)');
    }finally{db.close();}
  }
}

async function archivedMemory(root,native){
  if(!native)return [];
  const scope=new Set([...native.bots.map(id=>'bot:'+id),...native.rooms.map(id=>'group:'+id)]);
  if(!scope.size)return [];
  const filename=descendant(root,path.join(nativeMemory,'journal.jsonl')), paths=[];
  if(!await safeParent(root,filename))return paths;
  const document=await fs.open(filename,constants.O_RDONLY|constants.O_NOFOLLOW).then(async file=>{
    try{return await file.readFile('utf8');}finally{await file.close();}
  }).catch(absent);
  if(document===null)return paths;
  const lines=document.split('\n');
  const keep=[];
  for(const line of lines){
    let item;
    try{item=JSON.parse(line);}catch{}
    if(!scope.has(item?.scope)){keep.push(line);continue;}
    if(item.op==='archive'&&/^archive\/[a-z0-9_-]+$/i.test(item.to))paths.push(path.join(nativeMemory,item.to));
  }
  if(keep.length!==lines.length){
    await removeOwned(root,paths);
    const temp=filename+'.'+randomUUID();
    try{
      await fs.writeFile(temp,keep.join('\n'),{flag:'wx',mode:0o600});
      await fs.rename(temp,filename);
    }finally{await fs.rm(temp,{force:true});}
  }
  return paths;
}

async function removeOwned(root,files){
  for(const relative of files){
    const filename=descendant(root,relative);
    if(await safeParent(root,filename))await fs.rm(filename,{recursive:true,force:true});
  }
}

export async function purgeCourseFiles(root,plan) {
  root=await fs.realpath(root);
  const native=plan.native, paths=[...plan.files];
  if(native){
    for(const bot of native.bots){
      paths.push(path.join(nativeMemory,'bots',opaqueId(bot)),path.join(nativeMemory,'summaries',opaqueId(bot)+'.json'),
        path.join(nativeRoot,'browser-profiles',bot),path.join(nativeRoot,'browser-downloads',bot),
        path.join(nativeRoot,'side',bot+'.json'),path.join(nativeRoot,'btw',bot));
    }
    for(const room of native.rooms)paths.push(path.join(nativeMemory,'groups',opaqueId(room)),path.join(nativeRoot,'ledger','group-'+room+'.jsonl'));
    for(const id of native.ids)paths.push(path.join(nativeMemory,'snapshots',opaqueId(id)+'.md'));
    for(const book of native.pairs??[])paths.push(path.join(nativeRoot,'ledger',book));
    await archivedMemory(root,native);
    await nativeIndexes(root,native);
  }
  await removeOwned(root,paths);
  for(const {dir,id} of plan.native?.sessions??[]){
    const filename=descendant(root,dir);
    if(!await safeParent(root,filename))continue;
    const status=await fs.lstat(filename).catch(absent);
    if(!status)continue;
    if(!status.isDirectory() || await fs.realpath(filename)!==filename)
      throw managementError('无法确认要清理的会话目录。',409);
    const handle=await acquireNativeSessionLock(path.join(filename,'session.lock'));
    try{
      for(const item of await fs.readdir(filename)){
        if(item==='session.lock')continue;
        if(!/^session(?:\.v[1-9]\d*)?\.jsonl$/.test(item))
          throw managementError('原生会话目录中存在需要保留的未知文件。',409);
        const file=path.join(filename,item);
        const reader=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW);
        try{
          const stream=reader.createReadStream({autoClose:false,end:64*1024});
          let header='';
          for await(const chunk of stream){
            header+=chunk;
            if(header.includes('\n'))break;
          }
          const info=JSON.parse(header.split('\n')[0]);
          if(info.type!=='session'||info.id!==id)throw managementError('原生会话标识与清理范围不匹配。',409);
        }finally{await reader.close().catch(()=>{});}
        await fs.unlink(file);
      }
      await fs.unlink(path.join(filename,'session.lock')).catch(absent);
      await fs.rmdir(filename);
    }finally{await handle.close();}
  }
}
