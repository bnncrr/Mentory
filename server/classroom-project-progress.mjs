import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {atomicWrite} from './store.mjs';

const failure=(message,status,code)=>Object.assign(new Error(message),{status,code});
const object=value=>value && typeof value==='object' && !Array.isArray(value);
const text=(value,max)=>typeof value==='string' && value.length<=max;
const pick=(value,keys)=>Object.fromEntries(keys.filter(key=>Object.hasOwn(value,key)).map(key=>[key,value[key]]));
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

function requireState(valid){
  if(!valid)throw failure('项目学习进度与课堂设计不匹配。',422,'PBL_PROGRESS_INVALID');
}

function jsonTree(value,depth=0){
  if(typeof value==='string' || typeof value==='boolean' || value===null || Number.isFinite(value))return;
  requireState(depth<24 && (object(value) || Array.isArray(value)));
  for(const [key,child] of Object.entries(value)){
    requireState(!['__proto__','prototype','constructor'].includes(key));
    jsonTree(child,depth+1);
  }
}

function records(items,check,max=10000){
  requireState(Array.isArray(items) && items.length<=max);
  for(const item of items){
    requireState(object(item));
    check(item);
  }
  return items;
}

function learnerProject(design,project){
  requireState(object(project) && ['hero','generating','workspace','completed'].includes(project.uiPhase) &&
    ['active','completed','designing','review','archived'].includes(project.status) &&
    ['','beginner','intermediate','advanced'].includes(project.proficiency) && text(project.updatedAt,64));
  const milestones=new Set(design.milestones.map(item=>item.id));
  const tasks=new Map(design.milestones.flatMap(item=>item.microtasks.map(task=>[task.id,item.id])));
  const actors=new Set([...design.roles.map(item=>item.id),'simulator']);
  const characters=new Set(design.scenario?.characters.map(item=>item.id));
  const scope=item=>{
    if(item.milestoneId!==undefined)requireState(milestones.has(item.milestoneId));
    if(item.microtaskId!==undefined)requireState(tasks.has(item.microtaskId) &&
      (item.milestoneId===undefined || tasks.get(item.microtaskId)===item.milestoneId));
  };
  const knownIds=(items,original)=>{
    requireState(Array.isArray(items) && items.length===original.length);
    const byId=new Map(items.map(item=>[item?.id,item]));
    requireState(original.every(item=>byId.has(item.id)));
    return byId;
  };
  const currentMilestones=knownIds(project.milestones,design.milestones);
  const newMilestones=design.milestones.map(milestone=>{
    const current=currentMilestones.get(milestone.id);
    requireState(['locked','active','completed'].includes(current.status));
    const currentTasks=knownIds(current.microtasks,milestone.microtasks);
    return {id:milestone.id,...pick(current,['status','internalAssessment']),microtasks:milestone.microtasks.map(task=>{
      const currentTask=currentTasks.get(task.id);
      requireState(['todo','in_progress','completed','skipped'].includes(currentTask.status));
      return {id:task.id,...pick(currentTask,['status','internalAssessment','completionReason','engagement'])};
    })};
  });

  const submissions=records(project.submissions,item=>{
    scope(item);
    requireState(tasks.has(item.microtaskId) && ['text','file','link'].includes(item.kind) &&
      text(item.id,160) && text(item.createdAt,64) && text(item.content,8*1024*1024));
    for(const key of ['filename','mimeType','summary'])if(item[key]!==undefined)requireState(text(item[key],64000));
    if(item.fileUrl!==undefined){
      const comma=typeof item.fileUrl==='string' ? item.fileUrl.indexOf(',') : -1;
      requireState(item.kind==='file' && text(item.fileUrl,3*1024*1024) && comma>0 &&
        /^data:image\/[a-z0-9.+-]+;base64$/i.test(item.fileUrl.slice(0,comma)) &&
        /^[A-Za-z0-9+/]+={0,2}$/.test(item.fileUrl.slice(comma+1)));
    }
  }).map(item=>pick(item,['id','microtaskId','milestoneId','kind','content','filename','mimeType','fileUrl','summary','createdAt']));
  const evaluations=records(project.evaluations,item=>{
    scope(item);
    requireState(['task','milestone','final'].includes(item.kind) && text(item.id,160) &&
      text(item.feedback,64000) && text(item.createdAt,64));
    if(item.kind==='task')requireState(tasks.has(item.microtaskId));
    if(item.kind==='milestone')requireState(milestones.has(item.milestoneId));
    for(const key of ['strengths','improvements','whatYouBuilt','whatYouLearned']){
      if(item[key]!==undefined || key==='strengths' || key==='improvements')
        requireState(Array.isArray(item[key]) && item[key].length<=100 && item[key].every(entry=>text(entry,64000)));
    }
    if(item.whatsNext!==undefined)requireState(text(item.whatsNext,64000));
    if(item.actGoals!==undefined)records(item.actGoals,act=>scope(act),30);
  }).map(item=>pick(item,['id','kind','microtaskId','milestoneId','feedback','strengths','improvements','score','stars',
    'whatYouBuilt','whatYouLearned','whatsNext','actGoals','createdAt']));
  const threads=records(project.threads,thread=>{
    requireState(actors.has(thread.agentId) && (thread.earlierSummary===undefined || text(thread.earlierSummary,64000)));
    records(thread.messages,item=>{
      scope(item);
      requireState(text(item.id,160) && text(item.content,64000) && text(item.ts,64) &&
        ['user','instructor','evaluator','mentor','collaborator','simulator','system'].includes(item.roleType) &&
        (item.agentId===undefined || actors.has(item.agentId)) &&
        (item.characterId===undefined || characters.has(item.characterId)));
    });
  },24).map(thread=>({...pick(thread,['agentId','earlierSummary']),
    messages:thread.messages.map(item=>pick(item,['id','agentId','roleType','content','ts','microtaskId','milestoneId','toolCalls','characterId']))}));
  requireState(new Set(threads.map(thread=>thread.agentId)).size===threads.length);
  for(const key of ['engagementEvents','runtimeEvents']){
    if(project[key]!==undefined)records(project[key],item=>{
      scope(item);
      for(const key of ['nextMicrotaskId','activatedMicrotaskId'])if(item[key]!==undefined)
        requireState(tasks.get(item[key])===item.nextMilestoneId && tasks.has(item[key]));
      for(const key of ['completedMilestoneId','nextMilestoneId'])if(item[key]!==undefined)requireState(milestones.has(item[key]));
      if(item.actorRoleId!==undefined)requireState(actors.has(item.actorRoleId));
      requireState(text(item.id,160) && text(item.kind,80) && text(item.ts,64));
    });
  }
  if(project.pendingTaskCompletion!==undefined){
    requireState(object(project.pendingTaskCompletion) && tasks.has(project.pendingTaskCompletion.microtaskId));
    scope(project.pendingTaskCompletion);
  }
  if(project.pendingHandover!==undefined){
    const handover=project.pendingHandover;
    requireState(object(handover) && milestones.has(handover.completedMilestoneId) && milestones.has(handover.nextMilestoneId));
    if(handover.nextTaskId!==undefined)requireState(tasks.get(handover.nextTaskId)===handover.nextMilestoneId);
  }

  const learner=pick(project,['uiPhase','status','proficiency','updatedAt','engagementEvents','runtimeEvents','runtimeResetEpoch',
    'proficiencyAssessment','pendingHandover','pendingTaskCompletion','pendingOpenTaskPriorQuizResults']);
  const state={...learner,milestones:newMilestones,threads,submissions,evaluations};
  jsonTree(state);
  return state;
}

function restoreProject(design,state){
  return {...design,...state,milestones:design.milestones.map((milestone,index)=>({
    ...milestone,...state.milestones[index],microtasks:milestone.microtasks.map((task,offset)=>({
      ...task,...state.milestones[index].microtasks[offset],
    })),
  }))};
}

export function createClassroomProjectProgress(dataDir,workspaceId){
  const directory=path.join(dataDir,'classroom-projects','learner');
  const writes=new Map();
  const read=filename=>fs.readFile(filename,'utf8').then(JSON.parse,error=>{
    if(error.code==='ENOENT')return null;
    throw error;
  });

  return async (classroom,artifactId,version,input)=>{
    const designs=new Map(classroom.scenes.flatMap(scene=>{
      if(scene.type!=='pbl' || scene.content.projectV3)return [];
      const design=scene.content.projectV2;
      return [[scene.id,design]];
    }));
    const scope=['video',workspaceId,classroom.courseId,classroom.classroomId];
    const filename=sceneId=>path.join(directory,digest([...scope,artifactId,version,sceneId])+'.json');

    if(input===undefined){
      const states=await Promise.all([...designs.keys()].map(async sceneId=>[sceneId,await read(filename(sceneId))]));
      return {states:Object.fromEntries(states.filter(([,state])=>state).map(([sceneId,{revision,project}])=>[
        sceneId,{revision,project:restoreProject(designs.get(sceneId),project)},
      ]))};
    }
    const {sceneId,baseRevision,project,operationId}=input??{};
    if(!designs.has(sceneId))throw failure('没有找到这节课堂的普通项目。',404,'PBL_PROGRESS_SCENE');
    if(!Number.isSafeInteger(baseRevision) || baseRevision<0 || !/^[a-f0-9-]{12,64}$/.test(operationId??''))
      throw failure('项目学习进度的修订号无效。',400,'PBL_PROGRESS_REVISION');
    const learner=learnerProject(designs.get(sceneId),project);
    const file=filename(sceneId);
    const write=(writes.get(file)??Promise.resolve()).catch(()=>{}).then(async()=>{
      const current=await read(file);
      const revision=current?.revision??0;
      const identical=isDeepStrictEqual(current?.project,learner);
      if(identical && (current.operationId===operationId || baseRevision===revision || baseRevision===revision-1))
        return {revision};
      if(baseRevision!==revision || current?.operationId===operationId)
        throw failure('此项目已在另一页面保存。请保留当前输入，并重新打开课堂查看已保存进度。',409,'PBL_PROGRESS_CONFLICT');
      await fs.mkdir(directory,{recursive:true,mode:0o700});
      await atomicWrite(file,JSON.stringify({revision:revision+1,operationId,project:learner}));
      return {revision:revision+1};
    });
    writes.set(file,write);
    try{return await write;}
    finally{if(writes.get(file)===write)writes.delete(file);}
  };
}
