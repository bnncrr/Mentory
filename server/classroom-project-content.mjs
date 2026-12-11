import {isPBLProject} from '@openmaic/dsl';
import {localProjectRef} from './classroom-project.mjs';

function check(value,message){
  if(!value)throw Object.assign(new Error(message),{status:400});
}

const identifier=/^[\w-]{1,100}$/;
const color=/^#(?:[\da-f]{3}|[\da-f]{6})$/i;
const roleTypes=['user','instructor','evaluator','mentor','collaborator','simulator','system'];
function text(value,max,{empty=false}={}){
  check(typeof value==='string' && value.length<=max && (empty || value.trim()),'项目场景文字缺失或过长。');
  return value;
}
function identifierOf(value){
  check(typeof value==='string' && identifier.test(value),'项目标识无效。');
  return value;
}
function list(value,min,max,convert){
  check(Array.isArray(value) && value.length>=min && value.length<=max,'项目条目数量无效。');
  return value.map(convert);
}
function textFields(source,limits){
  return Object.fromEntries(Object.entries(limits).flatMap(([key,max])=>source[key]===undefined?[]:
    [[key,text(source[key],max,{empty:true})]]));
}
function unique(items){
  check(new Set(items.map(item=>item.id)).size===items.length,'项目标识重复。');
  return items;
}

export function projectResources(resources,{frozen=false}={}){
  return list(resources,0,30,resource=>{
    const name=text(resource?.name,160);
    const {url,materialId,sha256,page}=resource;
    if(url!==undefined){
      const base=new URL('https://classroom.invalid/');
      check(typeof url==='string' && url.length<=1000 && url && !/[\s\\\x00-\x1f\x7f]/.test(url) &&
        !/^(?:\/\/|[a-z][\w+.-]*:)/i.test(url) && new URL(url,base).origin===base.origin,
        '课堂项目仅支持同源相对资源。');
    }
    if(frozen && materialId!==undefined){
      identifierOf(materialId);
      check(typeof sha256==='string' && /^[a-f0-9]{64}$/i.test(sha256) &&
        (page===undefined || Number.isSafeInteger(page) && page>=1),'项目资料来源无效。');
    }
    return {name,...(url!==undefined && {url}),...(frozen && materialId!==undefined &&
      {materialId,sha256,...(page!==undefined && {page})})};
  });
}

function designScenario(value){
  check(value && typeof value==='object' && !Array.isArray(value),'项目情境无效。');
  const characters=unique(list(value.characters,0,8,item=>({id:identifierOf(item?.id),name:text(item.name,160),
    persona:text(item.persona,4000),...textFields(item,{situation:4000,boundaries:4000,openingLine:4000})})));
  const result={setting:text(value.setting,8000),characters,...textFields(value,{goal:4000,rules:4000,learnerRole:2000})};
  if(value.sceneVisual!==undefined){
    const visual=value.sceneVisual;
    check(visual && typeof visual==='object' && !Array.isArray(visual),'项目情境配色无效。');
    result.sceneVisual={...textFields(visual,{caption:1000}),...(visual.motifs!==undefined &&
      {motifs:list(visual.motifs,0,8,item=>text(item,300))})};
    for(const key of ['bg1','bg2','accent']){
      if(visual[key]===undefined)continue;
      check(typeof visual[key]==='string' && color.test(visual[key]),'项目情境配色无效。');
      result.sceneVisual[key]=visual[key];
    }
  }
  return result;
}

function taskDesign(task,order){
  return {id:identifierOf(task?.id),title:text(task.title,500),status:'todo',assignee:'user',order,
    hints:list(task.hints??[],0,12,hint=>text(hint,2000)),
    ...textFields(task,{description:4000,completionCriteria:4000,successWhen:4000,
      characterObjective:2000,skillFocus:2000,narration:2000,learnerBrief:4000})};
}

function milestoneDesign(milestone,order){
  const result={id:identifierOf(milestone?.id),title:text(milestone.title,160),status:order===0?'active':'locked',order,
    microtasks:list(milestone.microtasks,0,Infinity,taskDesign),
    ...textFields(milestone,{description:4000,briefing:8000,completionCriteria:4000,debrief:4000})};
  if(milestone.scenarioStage!==undefined){
    check(['prep','roleplay','wrapup'].includes(milestone.scenarioStage),'项目情境阶段无效。');
    result.scenarioStage=milestone.scenarioStage;
  }
  if(milestone.synthesisCheck!==undefined)result.synthesisCheck={coreConcept:text(milestone.synthesisCheck?.coreConcept,2000)};
  if(milestone.documents!==undefined)result.documents=unique(list(milestone.documents,0,16,doc=>{
    check(['markdown','reference','starter_file'].includes(doc?.docType),'项目文件类型无效。');
    return {id:identifierOf(doc.id),title:text(doc.title,160),content:text(doc.content,16000,{empty:true}),docType:doc.docType};
  }));
  return result;
}

export function nativeProjectContent(raw){
  if(raw.projectV3!==undefined){
    const ref=raw.projectV3;
    check(raw.projectV2===undefined && ref?.id===localProjectRef.id && ref.version===localProjectRef.version,
      '这节课引用了未安装的 PBL 项目版本。');
    return {type:'pbl',projectV3:{...localProjectRef}};
  }
  const project=raw.projectV2;
  check(isPBLProject(project) && Buffer.byteLength(JSON.stringify(project))<=256*1024,'原生项目场景无效或过大。');
  const roles=unique(list(project.roles,1,12,role=>{
    check(roleTypes.includes(role?.type),'项目角色无效。');
    return {id:identifierOf(role.id),type:role.type,name:text(role.name,160),...textFields(role,{description:4000,systemPrompt:12000})};
  }));
  check(roles.some(role=>role.type==='instructor'),'项目需要指导老师。');
  const milestones=unique(list(project.milestones,1,12,milestoneDesign));
  unique(milestones.flatMap(item=>item.microtasks));
  check(milestones.every(item=>item.microtasks.length || item.scenarioStage==='prep' || item.scenarioStage==='wrapup'),
    '项目里程碑缺少任务。');
  const scenario=project.scenario===undefined?undefined:designScenario(project.scenario);
  const threads=[...new Set([...roles.filter(role=>role.type==='instructor').map(role=>role.id),
    ...(scenario?.characters.length && milestones.some(item=>item.scenarioStage==='roleplay')?['simulator']:[])])]
    .map(agentId=>({agentId,messages:[]}));
  const native={type:'pbl',projectV2:{title:text(project.title,160),description:text(project.description,8000),
    ...textFields(project,{learningObjective:4000,languageDirective:2000}),language:text(project.language,40,{empty:true}),
    tags:list(project.tags,0,20,item=>text(item,100)),gains:list(project.gains??[],0,16,item=>text(item,2000)),
    proficiency:text(project.proficiency,24,{empty:true}),uiPhase:'hero',status:'active',roles,milestones,
    ...(scenario && {scenario}),...(project.schemaVersion===1 && {schemaVersion:1}),
    submissions:[],evaluations:[],threads,engagementEvents:[],
    createdAt:new Date(Date.parse(project.createdAt)||0).toISOString(),updatedAt:new Date(Date.parse(project.updatedAt)||0).toISOString()}};
  const extra=raw.mentoryProject;
  if(extra!==undefined){
    check(extra && typeof extra==='object' && !Array.isArray(extra),'项目资料无效。');
    native.mentoryProject={resources:projectResources(extra.resources??[],{frozen:true}),...textFields(extra,{deliverable:4000})};
  }
  return native;
}

export function projectRenderView(content){
  if(content.projectV3)return {type:'pbl',projectV3:content.projectV3};
  const {projectV2:project,mentoryProject}=content;
  return {type:'pbl',project:{title:project.title,brief:project.description,
    drivingQuestion:project.scenario?.goal || project.learningObjective || project.title,
    roles:project.roles.map(role=>({name:role.name,mission:role.description??''})),
    milestones:project.milestones.map(item=>({title:item.title,deliverable:item.description??'',
      checklist:item.microtasks.map(task=>task.title),tasks:item.microtasks,documents:item.documents})),
    resources:mentoryProject?.resources??[],deliverable:mentoryProject?.deliverable??''}};
}
