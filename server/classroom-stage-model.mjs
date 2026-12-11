import {randomUUID} from 'node:crypto';
import {classroomFailure} from './classroom-budget.mjs';
import {callClassroomText,classroomTextRequest} from './classroom-llm.mjs';

const invalid=message=>classroomFailure(message,'CLASSROOM_STAGE_REQUEST',422);
const unavailable=()=>classroomFailure('课堂模型没有返回可用的回复，请重试。','CLASSROOM_STAGE_MODEL_RESPONSE',502);
const text=value=>typeof value==='string'&&value.trim()?value:'';
const limited=(value,max)=>text(value).trim().slice(0,max);
const stageRequest=(connection,system,content,options)=>callClassroomText(classroomTextRequest({connection,
  messages:[{role:'system',content:system},{role:'user',content}]}),options);
function messageText(message){
  return text(message?.content) || (Array.isArray(message?.parts)?message.parts.filter(part=>part.type==='text')
    .map(part=>text(part.text)).join('\n'):'');
}

export async function runClassroomStageModel({operation,input,classroom,connection,signal,fetchImpl=fetch}){
  const scene=classroom.scenes.find(scene=>scene.id===input.sceneId);
  if(!scene)throw invalid('请先打开要讨论的场景。');
  const lessonContext=JSON.stringify({classroom:classroom.title,scene:scene.title,
    slide:scene.content.canvas?.elements.map(element=>element.latex ?? element.content ?? element.caption).filter(Boolean),
    narration:scene.actions.filter(action=>action.type==='speech').map(action=>action.text)});
  let system,prompt,agents,points=1,projectRole,evaluationScope;
  if(operation==='project-discussion'){
    const project=scene.type==='pbl' && scene.content.projectV2;
    if(!project)throw invalid('请先打开项目场景。');
    const action=input.projectAction??'instructor';
    if(!['instructor','open-task','simulator','evaluate'].includes(action))throw invalid('项目操作无效。');
    const taskMilestone=input.taskId===undefined?undefined:project.milestones.find(item=>item.microtasks.some(task=>task.id===input.taskId));
    const milestone=input.milestoneId===undefined?taskMilestone:project.milestones.find(item=>item.id===input.milestoneId);
    if(input.taskId!==undefined && (!taskMilestone || taskMilestone!==milestone) || input.milestoneId!==undefined && !milestone)
      throw invalid('项目任务与当前里程碑不匹配。');
    const task=milestone?.microtasks.find(task=>task.id===input.taskId);
    const character=action==='simulator'?project.scenario?.characters[0]:undefined;
    if(action==='simulator' && (!character || milestone?.scenarioStage!=='roleplay'))throw invalid('请先进入对应的项目情境。');
    const instructor=project.roles.find(role=>role.type==='instructor');
    const role=action==='evaluate'?project.roles.find(role=>role.type==='evaluator')??instructor:instructor;
    projectRole=character?{id:'simulator',name:character.name,type:'simulator',characterId:character.id}:
      {id:role.id,name:role.name,type:role.type};
    agents=[{...projectRole,role:projectRole.type,persona:character?.persona??role.systemPrompt??role.description}];
    if(!Array.isArray(input.messages))throw invalid('课堂讨论消息无效。');
    const recent=input.messages.filter(item=>['user','assistant'].includes(item?.role))
      .map(item=>({role:item.role,content:messageText(item)})).filter(item=>item.content);
    const question=recent.findLast(item=>item.role==='user')?.content;
    if(!question && action!=='evaluate')throw invalid('请写下想问的问题。');
    if(action==='evaluate'){
      const kind=input.kind;
      if(!['task','milestone','final'].includes(kind) || kind==='task' && !task ||
          kind==='milestone' && (!milestone || task) || kind==='final' && (milestone || task))
        throw invalid('项目反馈范围无效。');
      evaluationScope={kind,...(milestone && {milestoneId:milestone.id}),...(task && {microtaskId:task.id})};
      system='按项目任务与学生提交给出反馈。只返回 JSON 对象，字段为 feedback、strengths、improvements、score、stars、whatYouBuilt、whatYouLearned、whatsNext。';
    }else{
      system=character?'以归档中的情境角色回应学生，遵守角色边界。':
        '引导学生完成项目当前步骤，保留学生独立完成任务的空间。';
      system+='使用课堂所用语言，只返回 JSON 数组，每项是 {"agentId":"角色ID","text":"发言"}。';
    }
    if(input.submissions!==undefined && !Array.isArray(input.submissions))throw invalid('项目提交内容无效。');
    const submissions=(input.submissions??[]).flatMap(item=>{
      const owner=project.milestones.find(entry=>entry.microtasks.some(candidate=>candidate.id===item?.microtaskId));
      if(!owner || item.milestoneId!==undefined && item.milestoneId!==owner.id ||
        milestone && owner.id!==milestone.id || task && item.microtaskId!==task.id)return [];
      return [{milestoneId:owner.id,microtaskId:item.microtaskId,content:text(item.content)}];
    });
    prompt=JSON.stringify({agents,recent,question,action,assessment:evaluationScope,
      milestone:milestone && {id:milestone.id,title:milestone.title,description:milestone.description,
        briefing:milestone.briefing,completionCriteria:milestone.completionCriteria},task,submissions,
      project:{title:project.title,description:text(project.description),learningObjective:project.learningObjective,
        materials:scene.content.mentoryProject,scenario:character?project.scenario:undefined},lessonContext});
  }else{
    const question=scene.type==='quiz' && scene.content.questions.find(item=>item.type==='short-answer' &&
      item.id===input.questionId);
    const answer=text(input.userAnswer);
    if(!question || !answer)throw invalid('找不到需要评分的课堂简答题。');
    points=question.points??1;
    system='根据题目和评分参考评价学生答案。返回 JSON {"score": 数字, "comment": "反馈"}。';
    prompt=JSON.stringify({question,answer,lessonContext});
  }
  let response;
  try{
    response=await stageRequest(connection,system,prompt,{signal,fetchImpl,streamIdleTimeoutMs:connection.streamIdleTimeoutMs});
  }catch(error){
    if(signal.aborted)throw error;
    throw classroomFailure('课堂模型连接失败，请检查连接。','CLASSROOM_STAGE_MODEL_TRANSPORT',502);
  }
  if(!response.ok){
    if(response.status===413)throw classroomFailure('当前模型无法接收这么多内容。原文仍在，可以分段讨论或换一个容量更大的模型。','CLASSROOM_STAGE_CONTEXT',413);
    throw classroomFailure('课堂模型请求失败（'+response.status+'）。可以保留原文重试。','CLASSROOM_STAGE_MODEL_UPSTREAM',502);
  }
  let data;
  try{
    data=JSON.parse(response.text.trim().replace(/^```(?:json)?\s*|\s*```$/g,''));
  }catch{throw unavailable();}
  if(operation==='grade'){
    if(!Number.isFinite(data?.score) || !limited(data.comment,2000))throw unavailable();
    return {result:{score:Math.max(0,Math.min(points,data.score)),comment:limited(data.comment,2000)}};
  }
  if(evaluationScope){
    const feedback=limited(data?.feedback,3000);
    if(!feedback)throw unavailable();
    const items=value=>Array.isArray(value)?value.map(item=>limited(item,300)).filter(Boolean):[];
    return {evaluation:{id:randomUUID(),...evaluationScope,feedback,strengths:items(data.strengths),improvements:items(data.improvements),
      ...(Number.isFinite(data.score) && {score:Math.max(0,Math.min(100,data.score))}),
      ...(Number.isFinite(data.stars) && {stars:Math.round(Math.max(0,Math.min(5,data.stars))*2)/2}),
      ...(evaluationScope.kind==='final' && {whatYouBuilt:items(data.whatYouBuilt),whatYouLearned:items(data.whatYouLearned),
        whatsNext:limited(data.whatsNext,600)}),createdAt:new Date().toISOString()}};
  }
  if(!Array.isArray(data) || !data.length)throw unavailable();
  const turns=data.map(turn=>{
    const agent=agents.find(agent=>agent.id===turn?.agentId);
    const text=limited(turn?.text,1800);
    if(!agent || !text)throw unavailable();
    return {agentId:agent.id,agentName:agent.name,agentColor:'#6745aa',messageId:randomUUID(),text,
      ...(projectRole && {roleType:projectRole.type,characterId:projectRole.characterId})};
  });
  return {turns};
}


export async function runClassroomProjectTutor({instructions,material,stage,files,recent,text,connection,signal,fetchImpl=fetch}){
  const response=await stageRequest(connection,instructions+'\n请依据本阶段材料给出简短的引导或评阅。学生自己编辑、运行和确认。',
    JSON.stringify({material,stage,files,recent,text}),{signal,fetchImpl,streamIdleTimeoutMs:connection.streamIdleTimeoutMs});
  if(!response.ok)throw classroomFailure('项目导师暂时不可用（'+response.status+'）。','PBL_TUTOR_UPSTREAM',502);
  const reply=limited(response.text,3000);
  if(!reply)throw unavailable();
  return reply;
}
