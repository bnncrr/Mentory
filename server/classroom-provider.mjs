import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isActionType} from '@openmaic/dsl';
import {
  buildCompleteScene,
  buildLanguageText,
  generateSceneActions,
  generateSceneContent,
  generateSceneOutlinesFromRequirements,
  parseActionsFromStructuredOutput,
  parseJsonResponse,
} from '@openmaic/generation';
import {synthesizeClassroom} from './classroom-tts.mjs';
import {callClassroomText,classroomTextRequest} from './classroom-llm.mjs';
import {assertSlideLayout,classroomSceneTypes,classroomSceneRequest,classroomSceneRequestMatches,validateClassroomArtifact,
  validateNativeClassroomActions,
  validateNativeClassroomContent} from './classroom-artifact.mjs';
import {reflowSlideCanvas} from '../public/classroom-player/slide-layout.js';
import {validateWidgetDocument} from './classroom-widget.mjs';

const fail = (message, code = 'CLASSROOM_GENERATION_FAILED', status = 503) =>
  Object.assign(new Error(message), {code, status});
const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const clip = (value, limit) => clean(value).slice(0, limit);
function resumeSlideLayout(canvas,page) {
  const arranged=reflowSlideCanvas(canvas);
  if(arranged!==canvas && (arranged.viewportRatio>2 || arranged.elements.some(element=>element.top>4096)))
    throw fail(`第 ${page} 页的旧稿无法排进画布，请让老师重新提出视频建议。`,'CLASSROOM_SLIDE_REPLAN',422);
  return arranged;
}

const languageDirective = '用简体中文教学。幻灯片简洁，口播像真人课堂，先提问再揭晓，算式写成可直接朗读的中文。';
const promptPolicy='openmaic-native-v1';
export const nativeRosterPolicy='openmaic-auto-v1';

function sourceMaterial(sources) {
  return (sources ?? []).map((source, index) => {
    const quote = clip(source?.quote, 1200);
    const summary = clip(source?.summary, 1800);
    const name = clip(source?.name || `资料 ${index + 1}`, 160);
    return quote ? `${name}：${quote}${summary ? `（上下文：${summary}）` : ''}` : `${name}：${summary}`;
  }).filter(Boolean).join('\n');
}

export function createClassroomModelRequest({connection,signal,replies,reserve,markSending,settle,beforeSend,verifyRetry,fetchImpl=fetch}) {
  const prepare=(system,user)=>classroomTextRequest({connection,
    messages:[{role:'system',content:system},{role:'user',content:user}],temperature:0.35});
  const digest=request=>createHash('sha256').update(request.body).digest('hex');
  const ask=async (phase,system,user,legacyPrompt,onLegacyReply) => {
    const request=prepare(system,user);
    const promptDigest=digest(request);
    signal.throwIfAborted();
    const saved=Object.hasOwn(replies??{},phase) && replies[phase];
    if (saved) {
      if(saved.promptDigest===promptDigest)return saved.text;
      // Earlier in-flight work kept the body digest only. Reconstruct its
      // prompt locally to authenticate its reply; send only the native body.
      if(!saved.policy && legacyPrompt && saved.promptDigest===digest(prepare(...legacyPrompt()))){
        onLegacyReply?.();
        return saved.text;
      }
      throw fail('已保存的模型回复与当前阶段的请求不符。','CLASSROOM_CHECKPOINT_PROMPT_CHANGED');
    }
    await verifyRetry?.(phase,promptDigest);
    await reserve(phase);
    let response, reply, sent=false, requestError;
    try {
      // Most preflight work happens before any send intent. A second check
      // covers changes while Store persisted that intent.
      await beforeSend();
      await markSending(phase,promptDigest);
      await beforeSend();
      signal.throwIfAborted();
      sent=true;
      response=await callClassroomText(request,{signal,fetchImpl,streamIdleTimeoutMs:connection.streamIdleTimeoutMs});
      if (response.complete && typeof response.text==='string' &&
          (response.text.trim() || phase.startsWith('actions-')))
        reply={promptDigest,policy:promptPolicy,text:response.text};
    } catch(error) {
      requestError=error;
    } finally {
      const state=await settle(phase,{sent,usage:response?.usage,received:response?.received,reply});
      if (!reply && state==='unknown')throw connection.rate
        ? fail('模型服务未返回完整结果，用量待确认。已保存回执，可以从未完成的阶段继续。','CLASSROOM_BUDGET_UNKNOWN')
        : fail('模型服务未返回完整结果。可以继续未完成的步骤。','CLASSROOM_REQUEST_UNKNOWN');
    }
    if (requestError) throw requestError;
    if (!reply)
      throw fail(`视频课堂生成返回不完整（${phase}）。`,'CLASSROOM_GENERATION_UPSTREAM');
    return reply.text;
  };
  ask.hasReply=phase=>Object.hasOwn(replies??{},phase);
  ask.hasLegacyReply=phase=>ask.hasReply(phase) && !replies[phase].policy;
  return ask;
}

function modelFailureAware(modelRequest) {
  let failure;
  // Some SDK phases report errors as structured results or fallbacks.
  const request=async (...args)=>{
    if (failure) throw failure;
    try { return await modelRequest(...args); }
    catch(error){ failure=error; throw error; }
  };
  return {request, check(){ if(failure) throw failure; }};
}

function generationError(label,error) {
  return Object.assign(fail(label+'：'+clip(error?.message ?? error,180),'CLASSROOM_GENERATION_SCENE',422),{cause:error});
}

function nativeOutline(item,order,goal) {
  return {...item,order,description:item.description || goal,keyPoints:item.keyPoints || [item.title],
    ...(item.type==='quiz' && {quizConfig:item.quizConfig ?? {questionCount:3,difficulty:'medium',questionTypes:['single','multiple']}}),
    ...(item.type==='pbl' && {pblConfig:item.pblConfig ?? {projectTopic:item.title,projectDescription:goal,targetSkills:[item.title]}})};
}

async function classroomModelStage(context,phase,system,user,validate,generate,{planner=false,native=false,legacyPrompt}={}) {
  const stored=context.checkpoints.stages[phase];
  if (stored) return stored;
  if(context.requestModel.hasReply?.(phase+'-repair') && !context.requestModel.hasReply?.(phase))
    throw fail('模型修复回复缺少对应的首条回复。','CLASSROOM_CHECKPOINT_PROMPT_CHANGED');
  let lastError;
  const attempts=planner?1:2;
  for (let attempt=0;attempt<attempts;attempt++){
    const stagePhase=attempt ? phase+'-repair' : phase;
    const error=attempt?'\n\n上一次输出不可用：'+String(lastError?.message||lastError).slice(0,180)+'。':'';
    const correction=attempt?error+'请修正当前阶段的输出。':'';
    const priorCorrection=attempt?error+
      '请严格按上面的结构重写，尤其确保 elements、questions、widget 或 project 里的数组非空且数量符合要求。':'';
    let value;
    const ai=modelFailureAware(context.requestModel);
    let plannerCalls=0;
    try {
      const raw=generate ? await generate((sdkSystem,sdkUser,onLegacyReply)=>{
        const call=planner?++plannerCalls:1;
        const callPhase=call===1?stagePhase:call===2?phase+'-repair':phase+'-repair-'+call;
        if(native)return ai.request(callPhase,sdkSystem,sdkUser+correction,
          ()=>legacyPrompt(sdkSystem,sdkUser,user+priorCorrection),onLegacyReply);
        const prompt=sdkUser+'\n\n'+user;
        return ai.request(callPhase,sdkSystem,prompt+correction,()=>[sdkSystem,prompt+priorCorrection]);
      },attempt) :
        JSON.parse((await ai.request(stagePhase,system,user+correction,()=>[system,user+priorCorrection]))
          .trim().replace(/^```(?:json)?\s*|\s*```$/gi,''));
      ai.check();
      value=validate(raw);
      if(!attempt && !planner && context.requestModel.hasReply?.(phase+'-repair'))
        throw fail('已保存的修复回复与首条回复不符。','CLASSROOM_CHECKPOINT_PROMPT_CHANGED');
    } catch(error) {
      ai.check();
      if(error?.code==='CLASSROOM_CHECKPOINT_PROMPT_CHANGED')throw error;
      lastError=generationError('视频课堂输出无效（'+phase+'）',error);
      if (attempt+1<attempts && lastError.cause?.code!=='CLASSROOM_SCENE_TYPE_MISMATCH')continue;
      await context.checkpoints.discard(phase,{repair:true});
      throw lastError;
    }
    await context.checkpoints.save(phase,value);
    return value;
  }
  throw generationError('视频课堂输出无效（'+phase+'）',lastError);
}

async function planLegacyClassroomCast(context,teacherName,requirements,outlines){
  const voiceIds=context.ttsModel?.spec?.voiceIds;
  return classroomModelStage(context,'cast',
    '按教案确定课堂成员。已有一位主讲老师；可由这位老师独讲，也可按本节需要添加同伴或嘉宾。为实际出现的人选音色。只返回 JSON {agents:[{role:"teacher"|"companion"|"guest",name,persona,voiceId?}]}。',
    requirements+'\n教案：'+JSON.stringify(outlines)+'\n主讲老师：'+(teacherName||'课程老师')+
      (voiceIds?.length?'\n可用音色编号：'+JSON.stringify(voiceIds):''),
    value=>{
      if(!Array.isArray(value?.agents) || value.agents.filter(agent=>agent?.role==='teacher').length!==1)
        throw Error('名册需要一位主讲老师。');
      const peers={companion:0,guest:0};
      return value.agents.map(agent=>{
        if(!['teacher','companion','guest'].includes(agent?.role) || typeof agent.name!=='string' || !agent.name.trim() ||
            agent.name.length>80 || agent.persona!==undefined && (typeof agent.persona!=='string' || agent.persona.length>2000) ||
            agent.voiceId!==undefined && !voiceIds?.includes(agent.voiceId))throw Error('名册包含无效角色或不可用音色。');
        const {role,persona,voiceId}=agent;
        const name=role==='teacher' ? clip(teacherName||agent.name,80) : agent.name;
        const serial=role==='teacher'?0:++peers[role];
        const id=role==='teacher'||role==='companion'&&serial===1?role:role+'-'+serial;
        return {id,role,name,...(persona?.trim() && {persona}),...(voiceId!==undefined && {voice:'sid:'+voiceId})};
      });
    });
}

// The upstream job's agent-profiles step is app-level (not part of the SDK).
// Keep its auto-roster inputs and roles, using only the installed voice catalog.
async function planNativeClassroomCast(context,{title,goal},outlines,language){
  const {stages,save}=context.checkpoints;
  const ask=context.requestModel;
  if(stages.cast)return stages.cast;
  if(ask.hasReply?.('cast-repair'))
    throw fail('已保存的修复回复不属于当前选角策略。','CLASSROOM_CHECKPOINT_PROMPT_CHANGED');
  const voices=[...new Set(context.ttsModel.spec.voiceIds)].map(sid=>'sid:'+sid);
  const system='You are an expert instructional designer. Generate agent profiles for a multi-agent classroom simulation. '+
    'Decide the appropriate number based on the course content and complexity. Return ONLY valid JSON, no markdown or explanation.';
  const user=[`Course name: ${title}`,`Course description: ${goal}`,'Scene outlines:',
    ...outlines.map(({title,description},index)=>`${index+1}. ${title}${description?' — '+description:''}`),
    `Language directive: ${language}. Agent names and personas must follow it.`,
    'Exactly one teacher. Let the course decide if it needs assistants or fellow students for live discussion.',
    'Choose voices that suit their roles and prefer different voices where available.',
    'Available local voices: '+JSON.stringify(voices),
    'Return {"agents":[{"name":"string","role":"teacher|assistant|student","persona":"string","voice":"one listed voice id"}]}.'
  ].join('\n');
  const text=await ask('cast',system,user);
  let profiles;
  const malformed=()=>fail('模型返回的课堂角色名单格式不正确。','CLASSROOM_GENERATION_CAST');
  try{profiles=JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/gi,'')).agents;}
  catch{throw malformed();}
  if(!Array.isArray(profiles) || profiles.some(agent=>!['teacher','assistant','student'].includes(agent?.role) ||
    typeof agent.name!=='string' || !agent.name.trim() || agent.name.length>80 ||
    agent.persona!==undefined && (typeof agent.persona!=='string' || agent.persona.length>2000)) ||
    profiles.length>0 && profiles.filter(agent=>agent.role==='teacher').length!==1)
    throw malformed();
  if(profiles.length<2){
    const {defaultClassroomAgents}=await import('./vendor/openmaic-director/director.cjs');
    profiles=defaultClassroomAgents;
  }
  const used=new Set(profiles.map(agent=>agent.voice).filter(voice=>voices.includes(voice)));
  const counts={teacher:0,assistant:0,student:0};
  const agents=profiles.map(({role,name,persona,voice},index)=>{
    const count=++counts[role],id=count===1?role:role+'-'+count;
    if(!voices.includes(voice))voice=voices.find(candidate=>!used.has(candidate))??voices[index%voices.length];
    used.add(voice);
    return {id,role,name,...(persona?.trim()&&{persona}),...(voice&&{voice})};
  });
  await save('cast',agents);
  return agents;
}

function priorActionPrompt(system,user,instruction,speakers,content,repair) {
  const narration='根据场景编写自然、可直接朗读的讲稿。按教学需要选择发言者和顺序，可由老师一人讲解，也可由现有角色交谈。教学动作只指向本场景实际存在的对象。';
  const format='每条预录讲稿用 {"type":"action","name":"speech","params":{"agentId":"角色 ID","text":"可直接朗读的文本"}}，用 agentId 绑定录音发言者。';
  const projected=content.canvas?{elements:content.canvas.elements.map(element=>
    ['image','video'].includes(element.type)?{id:element.id,type:element.type,alt:element.alt}:element)}:
    content.type==='interactive'?{widgetType:content.widgetType,widgetConfig:content.widgetConfig}:
    content.type==='pbl'?{projectV2:content.projectV2,materials:content.mentoryProject?.resources}:
    {questions:content.questions.map(({id,type,question,options})=>({id,type,question,options}))};
  return [system+'\n'+narration+format+'保留上游合法教学动作，包括独立的 discussion；教具动作只使用当前教具的实际目标。',
    user+'\n\n'+instruction+'\n角色：'+JSON.stringify(speakers)+'\n内容：'+JSON.stringify(projected)+repair];
}

function bindClassroomActions(actions,content,page,narratorId,agentIds){
  const temporaryAudio={};
  const projected=actions.map((action,position)=>{
    const id='action-'+(position+1);
    if(action.type!=='speech')return {...action,id};
    const audioId='preview-'+page+'-'+(position+1);
    temporaryAudio[audioId]={};
    // No narrator argument means replaying the original validation to
    // reconstruct a previously sent repair prompt.
    const agentId=Object.hasOwn(action,'agentId') ? action.agentId : narratorId;
    if(narratorId!==undefined && !agentIds.has(agentId))throw Error('课堂发言角色不在已确认的名册中。');
    return {...action,id,audioId,agentId};
  });
  return validateNativeClassroomActions(projected,content,agentIds,temporaryAudio);
}

export async function generateVideoClassroom(input,context) {
  const {courseId,classroomId,title,goal,teacherName,sources,outline=[],rosterPolicy}=input;
  const {onProgress,signal,archiveCreatedAt:archiveTime}=context;
  if (!courseId || !classroomId) throw fail('视频课堂缺少课程或目标课堂。','CLASSROOM_TARGET');
  if(rosterPolicy!==undefined && rosterPolicy!==nativeRosterPolicy)
    throw fail('视频课堂使用了无法恢复的选角策略。','CLASSROOM_CHECKPOINT_PROMPT_CHANGED');
  const request=classroomSceneRequest(input);
  const constrained=input.sceneKinds!==undefined || input.sceneMix!==undefined;
  const requirements=[`课堂：《${title}》`,`目标：${goal}`,`参考顺序：${outline.join(' / ')}`,sourceMaterial(sources)].join('\n');
  onProgress?.({phase:'outline'});
  let outlines, teachingLanguage=languageDirective;
  if (request.sceneMix && outline.length===request.sceneMix.length) {
    outlines=outline.map((title,index)=>({title,type:request.sceneMix[index],id:'outline-'+(index+1)}));
  } else {
    const shape=constrained?JSON.stringify(request):JSON.stringify({availableTypes:classroomSceneTypes});
    const instructions=constrained?'按已经确认的场景要求规划。':'根据目标和教案，自行决定场景数量、顺序和类型。';
    const legacySystem='编写简体中文课堂大纲，只返回 JSON {outlines:[{title,type,description,keyPoints}]}。'+instructions;
    const requirement=constrained ? requirements+'\n'+instructions+'\n'+shape : requirements;
    const plan=await classroomModelStage(context,'outline',undefined,requirements+'\n'+shape,value=>{
      if(!Array.isArray(value?.outlines) || !value.outlines.length ||
        value.outlines.some(item=>!classroomSceneTypes.includes(item?.type) || typeof item.title!=='string' ||
          !item.title.trim() || item.title.length>160) ||
        constrained && !classroomSceneRequestMatches(request,value.outlines))
        throw Error('大纲的场景不符合已确认要求。');
      return {outlines:value.outlines.map((item,index)=>({...item,id:'outline-'+(index+1)})),
        languageDirective:typeof value.languageDirective==='string' && value.languageDirective.trim() || languageDirective,
        courseTitle:value.courseTitle};
    }, async requestModel=>{
      const result=await generateSceneOutlinesFromRequirements({requirement},undefined,undefined,requestModel);
      if(!result.success)throw Error('OpenMAIC 未能生成课堂大纲。');
      return result.data;
    },{native:true,legacyPrompt:(_system,_user,prompt)=>[legacySystem,shape+'\n\n'+prompt]});
    // The first format-4 work records stored the array directly. Keep its
    // original context when rebuilding a paid downstream request.
    outlines=Array.isArray(plan)?plan:plan.outlines;
    if(!Array.isArray(plan))teachingLanguage=plan.languageDirective;
  }
  const count=outlines.length;
  const agents=rosterPolicy?await planNativeClassroomCast(context,{title,goal},outlines,teachingLanguage):
    await planLegacyClassroomCast(context,teacherName,requirements,outlines);
  const agentIds=new Set(agents.map(agent=>agent.id)), scenes=[];
  const narratorId=agents.find(agent=>agent.role==='teacher')?.id;
  const speakers=agents.map(({id,name,role,persona})=>({id,name,role,persona}));
  let previousSpeeches=[];
  for (const [index,item] of outlines.entries()) {
    signal.throwIfAborted();
    const page=index+1;
    const native=nativeOutline(item,index,goal);
    const sceneLanguage=buildLanguageText(teachingLanguage,typeof item.languageNote==='string'?item.languageNote:undefined);
    const instruction=requirements+`\n第 ${page} 个场景：${item.title}（${item.type}）`+
      (item.type==='interactive'?'\n教具在离线隔离窗运行。只用内置 HTML、CSS、SVG、Canvas 和经典 JavaScript，公式用 TeX 定界符。资源和数据均写在文档内部。':'');
    onProgress?.({phase:'content',page,total:count});
    const content=await classroomModelStage(context,'content-'+page,undefined,instruction,
      value=>{
        const checked=validateNativeClassroomContent(value);
        if(checked.type==='slide'){
          checked.canvas=resumeSlideLayout(checked.canvas,page);
          assertSlideLayout(checked.canvas,page);
        }
        return checked;
      },async requestModel=>{
        const generated=await generateSceneContent(native,requestModel,{agents:speakers,languageDirective:sceneLanguage,targetLanguage:'zh-CN'});
        if(!generated)throw Error('OpenMAIC 未返回可用的场景。');
        const scene=buildCompleteScene(native,generated,[],classroomId,{sceneId:'scene-'+page});
        if(!scene)throw Error('OpenMAIC 场景不符合课堂类型。');
        if(scene.type==='slide')scene.content.canvas.id=scene.id;
        if(scene.type==='interactive')scene.content.html=validateWidgetDocument(scene.content.html,{fromSdk:true});
        if(scene.type==='pbl'){
          const timestamp=new Date(archiveTime).toISOString();
          Object.assign(scene.content.projectV2,{createdAt:timestamp,updatedAt:timestamp});
          if(sources?.length)scene.content.mentoryProject={resources:sources.map(({name,url,materialId,sha256,page})=>
            ({name,url,materialId,sha256,page}))};
        }
        return scene.content;
      },{planner:item.type==='pbl'});
    onProgress?.({phase:'speech',page,total:count});
    const phase='actions-'+page;
    const source=content.canvas ? {elements:content.canvas.elements,background:content.canvas.background} : content;
    const options={agents:speakers,languageDirective:sceneLanguage,ctx:{pageIndex:page,totalPages:count,
      allTitles:outlines.map(entry=>entry.title),previousSpeeches}};
    const actions=await classroomModelStage(context,phase,undefined,'',
      value=>bindClassroomActions(value,content,page,narratorId,agentIds),async (requestModel,attempt)=>{
        const priorRepair=!attempt && context.requestModel.hasLegacyReply?.(phase+'-repair');
        let received=false;
        const generated=await generateSceneActions(native,source,async (system,user)=>{
          let legacy=false;
          const response=await requestModel(system,user,()=>{legacy=true;});
          received=true;
          if(priorRepair && !legacy)throw fail('已保存的修复回复与首条回复不符。','CLASSROOM_CHECKPOINT_PROMPT_CHANGED');
          let checked=response;
          // Only an exact match against the old wire body may use its old decoder.
          if(!legacy){
            const items=response.trim()?parseJsonResponse(response):[];
            if(!Array.isArray(items))throw Error('模型没有返回有效的课堂动作数组。');
            if(items.some(item=>{
              if(item?.type!=='action')return false;
              const params=item.params || item.parameters;
              return params && Object.hasOwn(params,'type') && params.type!==(item.name || item.tool_name);
            }))throw Error('课堂动作参数不能改变动作类型。');
            if(!items.length)return '[]';
            checked=JSON.stringify(items); // Validate and render exactly the same SDK-decoded array.
          }
          if(!parseActionsFromStructuredOutput(checked,item.type).some(action=>action.type==='speech' &&
            typeof action.text==='string' && action.text.trim()))throw Error('模型没有返回有效讲稿。');
          return checked;
        },options);
        if(!received)throw Error('OpenMAIC 未能生成场景动作提示。');
        if(priorRepair){
          bindClassroomActions(generated,content,page,undefined,agentIds);
          throw fail('已保存的修复回复与首条回复不符。','CLASSROOM_CHECKPOINT_PROMPT_CHANGED');
        }
        return generated.filter(action=>isActionType(action.type));
      },{native:true,legacyPrompt:(system,user,repair)=>priorActionPrompt(system,user,instruction,speakers,content,repair)});
    previousSpeeches=actions.filter(action=>action.type==='speech').map(action=>action.text);
    scenes.push({title:item.title,type:item.type,id:'scene-'+page,outlineId:item.id,content,actions,
      stageId:classroomId,order:index,createdAt:archiveTime,updatedAt:archiveTime});
  }
  const audio=Object.fromEntries(scenes.flatMap(scene=>scene.actions.filter(action=>action.type==='speech').map(action=>
    [action.audioId,{path:'audio/'+action.audioId+'.wav',mimeType:'audio/wav'}])));
  let document;
  try{
    const scope={courseId,classroomId,strict:true};
    document=validateClassroomArtifact({formatVersion:4,...scope,title,agents,outlines,scenes,audio,
      stage:{id:classroomId,name:title,language:'zh-CN',agentIds:agents.map(agent=>agent.id),
        createdAt:archiveTime,updatedAt:archiveTime}},scope);
  }catch(error){
    throw generationError('视频课堂整体校验失败',error);
  }
  return finishVideoClassroom(document,context,rosterPolicy);
}

async function finishVideoClassroom(document,{signal,onProgress,ttsModel,verifyTarget,workFiles,checkpoints,loadEngine},rosterPolicy) {
  const {directory}=workFiles;
  const artifactFile=path.join(directory,'classroom.json');
  await verifyTarget();
  signal.throwIfAborted();
  const total=document.scenes.reduce((sum,scene)=>sum+scene.actions.filter(action=>action.type==='speech').length,0);
  let completed=0;
  const update=()=>onProgress?.({phase:'tts',completed,total});
  update();
  await synthesizeClassroom(document,directory,{signal,model:ttsModel,loadEngine,useSavedVoices:true,
    restoreAudio:async (phase,file,key)=>{
      const restored=await workFiles.restore(file,checkpoints.stages[phase],key);
      if(restored){completed++;update();}
      return restored;
    },
    saveAudio:async (phase,file,key)=>{
      signal.throwIfAborted();
      const audio=await workFiles.keep(file,key);
      signal.throwIfAborted();
      await checkpoints.save(phase,audio);
      completed++;
      update();
    }});
  signal.throwIfAborted();
  if(!rosterPolicy)delete document.tts; // Keep the previously frozen output of older jobs as well.
  await fs.writeFile(artifactFile,JSON.stringify(document),{flag:'wx',mode:0o600});
  return {artifactFile};
}
