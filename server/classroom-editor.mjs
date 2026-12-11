import {reflowSlideCanvas} from '../public/classroom-player/slide-layout.js';
import {stageClassroomAgents,supportsNativeClassroomEdits} from '../public/classroom-player/archive-edit.js';
import {isDeepStrictEqual} from 'node:util';

const invalid=message=>Object.assign(new Error(message),{status:422,code:'CLASSROOM_EDIT_INVALID'});

function normalizeDraftActions(actions){
  if(!Array.isArray(actions))throw invalid('课堂教学动作无效。');
  return actions.map(value=>{
    if(!value || typeof value!=='object' || Array.isArray(value))throw invalid('课堂教学动作无效。');
    const {params,...action}=value;
    if(params===undefined)return action;
    if(!params || typeof params!=='object' || Array.isArray(params) || Object.hasOwn(params,'params') ||
      Object.entries(params).some(([key,field])=>Object.hasOwn(action,key) && !isDeepStrictEqual(action[key],field)))
      throw invalid('课堂教学动作字段不一致。');
    return {...action,...params};
  });
}

function assertNativeTimeline(scene,original){
  if(!original || scene.type!==original.type)throw invalid('新场景请通过课程老师生成对应讲稿。');
  const draft=scene.actions.filter(action=>action.type==='speech');
  const recorded=original.actions.filter(action=>action.type==='speech');
  if(draft.length!==recorded.length || draft.some((action,index)=>{
    const saved=recorded[index];
    return action.id!==saved.id || typeof action.text!=='string' || !action.text.trim() || action.text.length>4000 ||
      action.agentId!==(saved.agentId??saved.params?.agentId);
  }))throw invalid('请保留已有讲稿的顺序和发言者，只修改讲稿文字。');
}

function archiveDraftActions(scene,original,content,replaceSpeech){
  const targets=new Set(content.canvas?.elements.map(element=>element.id));
  const previous=new Map(original.actions.map(action=>[action.id,action]));
  return scene.actions.flatMap(action=>{
    const saved=previous.get(action.id);
    if(action.type==='speech')return [action.text===saved.text?saved:replaceSpeech(scene.id,saved,action.text)];
    // Remove a cue on a deleted object. An explicit retarget goes through validation.
    if(['spotlight','laser','play_video'].includes(action.type) && !targets.has(action.elementId) &&
      saved?.type===action.type && saved.elementId===action.elementId)return [];
    return [action];
  });
}

function restoreProjectedCaptions(elements,originals){
  const byId=new Map(elements.map(element=>[element.id,element]));
  const archivedIds=new Set(originals.map(element=>element.id));
  const folded=new Set(), parents=new Map();
  for(const original of originals.filter(element=>element.caption)){
    const parent=byId.get(original.id);
    const captionId=original.id+'--caption';
    const caption=byId.get(captionId);
    if(!parent || !caption || archivedIds.has(captionId))continue;
    const laterText=originals.filter(other=>other.type==='text' && other.top>original.top &&
      other.top<original.top+original.height && other.left<original.left+original.width &&
      original.left<other.left+other.width);
    const usable=Math.min(original.height,...laterText.map(other=>other.top-original.top));
    const height=Math.min(32,usable/3);
    const shown=usable-height;
    const plain=original.caption.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
    // OpenMAIC measures horizontal text height on entry to edit mode.
    if(caption.type!=='text' || caption.content!==plain || caption.defaultColor!=='#182638' ||
      caption.defaultFontName!=='Noto Sans CJK SC, sans-serif' || caption.left!==original.left ||
      caption.top!==original.top+shown || caption.width!==original.width || caption.rotate!==original.rotate ||
      caption.vertical || caption.fill || caption.outline || caption.shadow || caption.lock)continue;
    folded.add(captionId);
    parents.set(parent.id,{...parent,caption:original.caption,height:original.height+(parent.height-shown)});
  }
  return elements.filter(element=>!folded.has(element.id)).map(element=>parents.get(element.id)??element);
}

export function archiveNativeClassroomDraft(manifest,draft,replaceSpeech=()=>{
  throw invalid('修改讲稿需要重新录制这一段。');
}){
  if(!supportsNativeClassroomEdits(manifest))throw invalid('此课堂归档可使用原版编辑入口。');
  if(!Array.isArray(draft?.scenes) || !draft.scenes.length)
    throw invalid('请选择一个或多个有效的课堂场景。');
  const originals=new Map(manifest.scenes.map(scene=>[scene.id,scene]));
  const {stage}=manifest;
  const submittedCast=draft.stage?.generatedAgentConfigs;
  let agents=manifest.agents;
  if(submittedCast!==undefined){
    if(!Array.isArray(submittedCast) || submittedCast.length!==agents.length ||
      !isDeepStrictEqual(draft.stage.agentIds,stage.agentIds))
      throw invalid('已录制课堂的发言成员需要与讲稿对应。');
    const configs=new Map(submittedCast.map(config=>[config?.id,config]));
    const projected=stageClassroomAgents(agents);
    agents=agents.map((agent,index)=>{
      const config=configs.get(agent.id);
      if(!config || config.role!==projected[index].role)
        throw invalid('已录制课堂的发言成员需要与讲稿对应。');
      if(config.persona!==undefined && typeof config.persona!=='string')throw invalid('课堂角色说明需要文本。');
      const {persona,...rest}=agent;
      return {...rest,name:config.name,...(config.persona?.trim() && {persona:config.persona})};
    });
  }
  const scenes=draft.scenes.map((submitted,order)=>{
    const original=originals.get(submitted?.id);
    const scene={...submitted,actions:normalizeDraftActions(submitted?.actions)};
    assertNativeTimeline(scene,original);
    originals.delete(scene.id);
    let {content}=scene;
    if(scene.type==='pbl'){
      const project=original.content;
      if(project.projectV3)content=project;
      else if(content?.projectV2)content={type:'pbl',projectV2:content.projectV2,mentoryProject:project.mentoryProject};
      else content=project;
    }
    if(scene.type==='slide'){
      const {canvas}=content??{};
      if(!Array.isArray(canvas?.elements) || canvas.elements.some(element=>!element))
        throw invalid('画布元素无效。');
      const elements=restoreProjectedCaptions(canvas.elements,original.content.canvas.elements);
      content={...content,type:'slide',canvas:reflowSlideCanvas({...canvas,id:canvas.id??scene.id,elements})};
    }
    const actions=archiveDraftActions(scene,original,content,replaceSpeech);
    return {id:scene.id,stageId:stage.id,outlineId:original.outlineId,order,title:scene.title,type:scene.type,content,actions,
      createdAt:original.createdAt,updatedAt:original.updatedAt};
  });
  const used=new Set(scenes.flatMap(scene=>scene.actions.filter(action=>action.type==='speech').map(action=>action.audioId)));
  return {...manifest,formatVersion:4,stage,scenes,agents,
    audio:Object.fromEntries(Object.entries(manifest.audio).filter(([id])=>used.has(id)))};
}
