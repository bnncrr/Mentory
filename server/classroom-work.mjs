import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {readClassroomWave,rollbackClassroomEditArchive} from './classroom-artifact.mjs';
import {classroomFailure,reserveClassroomJob} from './classroom-budget.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const hex = /^[a-f0-9]{64}$/;
const workIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const modelPhase = /^(outline|cast|(?:content|actions)-[1-9][0-9]*)(?:-repair(?:-[0-9]+)?)?$/;
const phasePattern = /^(outline|cast|(?:content|actions)-[1-9][0-9]*|audio-[1-9][0-9]*)$/;

export function classroomWork(data,job,create=false) {
  const scope = sha(JSON.stringify([1,job.inputDigest,job.execution ?? null,job.baseArtifactVersionId,job.baseArtifactId ?? null]));
  const saved = data.work?.[job.workId];
  if (saved) {
    if (saved.scope!==scope)
      throw classroomFailure('视频课堂的恢复记录与原任务不符。','CLASSROOM_CHECKPOINT_SCOPE');
    return saved;
  }
  if (!create) return null;
  if (!workIdPattern.test(job.workId))
    throw classroomFailure('视频课堂恢复编号无效。','CLASSROOM_CHECKPOINT_SCOPE');
  return (data.work ??= {})[job.workId]={scope,stages:{},replies:{},
    archiveCreatedAt:Date.parse(job.createdAt)};
}

export function reserveClassroomWork(data,job,workId) {
  job.workId=workId;
  const work=classroomWork(data,job,true);
  reserveClassroomJob(data,job);
  work.owner=job.id;
}

export function currentClassroomWork(data,job) {
  const work=classroomWork(data,job);
  if (work?.owner!==job.id)
    throw classroomFailure('这次课堂生成已结束。','CLASSROOM_CHECKPOINT_OWNER');
  return work;
}

export function classroomCheckpoint(work,phase,value) {
  if (!phasePattern.test(phase))
    throw classroomFailure('视频课堂恢复阶段无效。','CLASSROOM_CHECKPOINT_PHASE');
  work.stages[phase]=value;
  for(const key of Object.keys(work.replies)){
    if(key===phase || key===phase+'-repair' || key.startsWith(phase+'-repair-'))delete work.replies[key];
  }
}

export function recordClassroomReply(work,phase,reply) {
  // The request adapter distinguishes a completed blank reply from a refusal
  // or a truncated response. Preserve its exact text for offline recovery.
  if (modelPhase.test(phase) && hex.test(reply?.promptDigest) && typeof reply?.text==='string' &&
      !Object.hasOwn(work.stages,phase.replace(/-repair(?:-[0-9]+)?$/,'')))
    work.replies[phase]=reply;
}

async function workDirectory(parent,name,create=false) {
  const directory=path.join(parent,name);
  if (create) await fs.mkdir(directory,{mode:0o700}).catch(error=>{if(error.code!=='EEXIST')throw error;});
  const stat=await fs.lstat(directory);
  if (!stat.isDirectory() || await fs.realpath(directory)!==directory)
    throw classroomFailure('视频课堂恢复目录不安全。','CLASSROOM_CHECKPOINT_PATH');
  return directory;
}

export async function clearClassroomScratch(dataDir,work={},rooms={}) {
  const root=await workDirectory(dataDir,'.classroom-work').catch(error=>{
    if (error.code!=='ENOENT') throw error;
  });
  if (!root) return;
  const entries=await fs.readdir(root,{withFileTypes:true});
  for (const {name} of entries.filter(entry=>entry.name==='tmp' || entry.isDirectory() && workIdPattern.test(entry.name))) {
    const directory=await workDirectory(root,name);
    if (!work[name]) {
      if(name==='tmp')for(const entry of await fs.readdir(directory,{withFileTypes:true})){
        if(entry.isDirectory() && /^attempt-[a-zA-Z0-9]+$/.test(entry.name))
          await rollbackClassroomEditArchive(dataDir,rooms,await workDirectory(directory,entry.name));
      }
      await fs.rm(directory,{recursive:true,force:true});
      continue;
    }
    const keep=new Set(Object.entries(work[name].stages)
      .filter(([phase])=>phase.startsWith('audio-')).map(([,record])=>record.sha256+'.wav'));
    const files=await fs.readdir(directory,{withFileTypes:true});
    for (const file of files) {
      if (file.isFile() && /^[a-f0-9]{64}\.wav$/.test(file.name) && !keep.has(file.name))
        await fs.unlink(path.join(directory,file.name));
    }
  }
}

export async function openClassroomScratch(dataDir) {
  const root=await workDirectory(dataDir,'.classroom-work',true);
  const scratch=await workDirectory(root,'tmp',true);
  const directory=await fs.mkdtemp(path.join(scratch,'attempt-'));
  return {directory,scratch,close:()=>fs.rm(directory,{recursive:true,force:true})};
}

export async function openClassroomWorkFiles(dataDir,workId) {
  if (!workIdPattern.test(workId))
    throw classroomFailure('视频课堂恢复编号无效。','CLASSROOM_CHECKPOINT_SCOPE');
  const root=await workDirectory(dataDir,'.classroom-work',true);
  const clips=await workDirectory(root,workId,true);
  const local=await openClassroomScratch(dataDir);
  return {
    ...local,
    async restore(file,record,key) {
      if (record?.key!==key || !hex.test(record.sha256)) return false;
      const saved=await readClassroomWave(path.join(clips,record.sha256+'.wav')).catch(()=>null);
      if (!saved || saved.sha256!==record.sha256) return false;
      await fs.writeFile(file,saved.bytes,{flag:'wx',mode:0o600});
      return true;
    },
    async keep(file,key) {
      const saved=await readClassroomWave(file).catch(()=>{
        throw classroomFailure('这一段讲解没有生成完整的 WAV，可以重试。','CLASSROOM_TTS_WAV_INVALID');
      });
      const staging=path.join(local.directory,'clip.tmp');
      const handle=await fs.open(staging,'wx',0o600);
      try {
        await handle.writeFile(saved.bytes);
        await handle.sync();
      } finally { await handle.close(); }
      await fs.rename(staging,path.join(clips,saved.sha256+'.wav'));
      return {key,sha256:saved.sha256};
    },
  };
}
