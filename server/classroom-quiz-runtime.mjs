import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isQuizAttemptSkeleton,RUNTIME_DSL_VERSION,RUNTIME_DSL_VERSION_KEY,validateRuntimeRecord,validateRuntimeSession} from '@openmaic/dsl';
import {atomicWrite} from './store.mjs';

const failure=(status,code,message,details)=>({status,body:{error:{code,message,details}}});
const invalid=()=>failure(422,'INVALID_QUIZ_RUNTIME','测验进度与归档内容不匹配。');
const missing=()=>failure(404,'SESSION_NOT_FOUND','没有找到此次测验作答。');
const ok=(body,status=200)=>({status,body});
const dict=value=>value && typeof value==='object' && !Array.isArray(value);

function validPayload(payload,questions){
  if(!isQuizAttemptSkeleton(payload) || payload.payloadVersion!==1)return false;
  const byId=new Map(questions.map(question=>[question.id,question]));
  for(const [id,answer] of Object.entries(payload.answers)){
    const question=byId.get(id);
    if(!question)return false;
    if(['short_answer','short-answer'].includes(question.type)){
      if(typeof answer!=='string')return false;
      continue;
    }
    const options=new Set(question.options.map(option=>option.value??option.id));
    if(question.multiple===true || question.type==='multiple'){
      if(!Array.isArray(answer) || new Set(answer).size!==answer.length || answer.some(option=>!options.has(option)))return false;
    }else if(answer!=='' && !options.has(answer))return false;
  }
  if(payload.phase!=='reviewed')return payload.results===undefined;
  if(!Array.isArray(payload.results) || payload.results.length!==questions.length ||
    new Set(payload.results.map(result=>result?.questionId)).size!==questions.length)return false;
  return payload.results.every(result=>{
    const question=byId.get(result?.questionId);
    return question && Number.isFinite(result.earned) && result.earned>=0 && result.earned<=(question.points??1) &&
      ['correct','incorrect'].includes(result.status) && (result.correct===null || typeof result.correct==='boolean') &&
      (result.aiComment===undefined || typeof result.aiComment==='string' && result.aiComment.length<=2000);
  });
}

export function createClassroomQuizRuntime(dataDir,workspaceId){
  const directory=path.join(dataDir,'classroom-quizzes','learner');
  const writes=new Map();
  return async (classroom,{artifactId,version,method,route,payload},stageId)=>{
    if(typeof route!=='string' || route.length>2000)return invalid();
    const scenes=new Map(classroom.scenes.filter(scene=>scene.type==='quiz').map(scene=>[scene.id,scene.content.questions]));
    if(!scenes.size)return missing();
    const scope=['video',workspaceId,classroom.courseId,classroom.classroomId];
    const key=createHash('sha256').update(JSON.stringify([...scope,artifactId,version])).digest('hex');
    const learnerKey='mentory-'+key;
    if(method==='GET' && route==='/learner-key')return ok({learnerKey});

    const listing='/runtime/stages/'+encodeURIComponent(stageId)+'/learners/'+learnerKey+'/sessions';
    const creating=method==='POST' && route==='/runtime/sessions';
    const listingSessions=method==='GET' && route===listing;
    const match=/^\/runtime\/sessions\/([^/?]+)(?:\/(records|status))?(?:\?sceneId=([^&]+))?$/.exec(route);
    let id, query;
    try{
      id=creating?payload?.id:match && decodeURIComponent(match[1]);
      query=match?.[3] && decodeURIComponent(match[3]);
    }catch{return invalid();}
    const topic=match?.[2];
    const reading=method==='GET' && match && (!topic || topic==='records') && (!query || topic==='records');
    const appending=method==='POST' && topic==='records' && !query;
    const completing=method==='PATCH' && topic==='status' && !query;
    if(!creating && !listingSessions && !reading && !appending && !completing)return invalid();

    const [prefix,stage,scene,learner,...retries]=typeof id==='string'?id.split(':'):[];
    let sceneId;
    try{sceneId=scene && decodeURIComponent(scene);}catch{return invalid();}
    if(!listingSessions && (typeof id!=='string' || id.length>1024 || prefix!=='quiz-attempt' ||
      stage!==encodeURIComponent(stageId) || !scenes.has(sceneId) ||
      scene!==encodeURIComponent(sceneId) || learner!==learnerKey || retries.length%2 ||
      retries.some((part,index)=>index%2? !/^[1-9]\d{0,8}$/.test(part):part!=='retry') ||
      query!==undefined && !scenes.has(query)))return invalid();

    const filename=path.join(directory,key+'.json');
    const access=async()=>{
      const entries=await fs.readFile(filename,'utf8').then(JSON.parse,error=>{
        if(error.code==='ENOENT')return [];
        throw error;
      });
      if(listingSessions)return ok(entries.map(entry=>entry.session));
      const entry=entries.find(item=>item.session.id===id);
      const persist=async()=>{
        await fs.mkdir(directory,{recursive:true,mode:0o700});
        await atomicWrite(filename,JSON.stringify(entries));
      };
      if(creating){
        if(entry)return failure(409,'SESSION_ALREADY_EXISTS','此次测验作答已存在。');
        if(payload.stageId!==stageId || payload.learnerKey!==learnerKey || payload.kind!=='quizAttempt' ||
          payload.status!=='active' || payload.sceneId!==undefined)return invalid();
        const {createdAt,updatedAt}=payload;
        const session={id,stageId,learnerKey,kind:'quizAttempt',status:'active',createdAt,updatedAt,
          [RUNTIME_DSL_VERSION_KEY]:RUNTIME_DSL_VERSION};
        if(!validateRuntimeSession(session).valid)return invalid();
        entries.push({session,records:[]});
        await persist();
        return ok(session,201);
      }
      if(!entry)return missing();
      const {session,records}=entry;
      if(reading)return ok(topic==='records'?(query && query!==sceneId?[]:records):session);
      if(!dict(payload))return invalid();

      const last=records.at(-1);
      const actualLastSeq=last?.seq??null;
      const {expectedLastSeq}=payload;
      if(expectedLastSeq!==null && (!Number.isSafeInteger(expectedLastSeq) || expectedLastSeq<0))return invalid();
      if(expectedLastSeq!==actualLastSeq)return failure(409,'RUNTIME_APPEND_CONFLICT','测验进度已更新。',
        {sessionId:id,expectedLastSeq,actualLastSeq});

      if(appending && session.status!=='active')return failure(409,'SESSION_INACTIVE',
        `cannot append to session ${JSON.stringify(id)} with status '${session.status}'`);
      const transition=completing?payload:payload.sessionTransition;
      if(transition!==undefined && (!dict(transition) || transition.status!=='completed'))return invalid();
      if(completing && last?.payload.phase!=='reviewed')return invalid();
      if(appending){
        const {id:recordId,sessionId,sceneId:recordScene,createdAt,payload:fact}=payload;
        if(sessionId!==id || recordScene!==sceneId || !validPayload(fact,scenes.get(sceneId)) ||
          Boolean(transition)!==(fact.phase==='reviewed'))return invalid();
        const record={id:recordId,sessionId,sceneId,createdAt,payload:fact,seq:(actualLastSeq??-1)+1};
        if(!validateRuntimeRecord(record).valid)return invalid();
        records.push(record);
      }
      if(transition){
        const updated={...session,status:transition.status,updatedAt:transition.updatedAt};
        if(!validateRuntimeSession(updated).valid)return invalid();
        entry.session=updated;
      }
      await persist();
      return completing?ok(null,204):ok(records.at(-1),201);
    };
    if(listingSessions || reading)return access();
    const write=(writes.get(filename)??Promise.resolve()).catch(()=>{}).then(access);
    writes.set(filename,write);
    try{return await write;}
    finally{if(writes.get(filename)===write)writes.delete(filename);}
  };
}
