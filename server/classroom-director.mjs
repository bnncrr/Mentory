import {providerModelOutput} from './model-selection.mjs';
import {once} from 'node:events';
import {classroomFailure} from './classroom-budget.mjs';
import {createDirectorLanguageModel,createDiscussionTransport} from './classroom-llm.mjs';
import {stageClassroomAgents} from '../public/classroom-player/archive-edit.js';

const retryDiscussion='课堂讨论未收到可用回复。可以在老师私聊继续，或在「设置 → 模型连接」选择支持工具调用的模型。';

const plain=value=>typeof value==='string'&&value.trim()?value:'';

export async function streamClassroomDiscussion({input,classroom,connection,signal,response,fetchImpl=fetch,assertConnection}) {
  const roster=new Map(classroom.agents.map(agent=>[agent.id,agent]));
  const scene=classroom.scenes.find(item=>item.id===input.sceneId);
  const messages=Array.isArray(input.messages) && input.messages.flatMap((message,index)=>{
    if(!['user','assistant'].includes(message?.role))return [];
    const parts=Array.isArray(message.parts)?message.parts.flatMap(part=>
      part?.type==='text' && plain(part.text)?[{type:'text',text:part.text}]:[]):[];
    if(!parts.length && plain(message.content))parts.push({type:'text',text:message.content});
    if(!parts.length)return [];
    const agent=message.role==='assistant' && roster.get(message.metadata?.agentId);
    return [{id:plain(message.id)||'message-'+index,role:message.role,parts,
      ...(agent && {metadata:{agentId:agent.id,senderName:agent.name,originalRole:'agent'}})}];
  });
  const settings=input.config;
  const discussion=settings?.sessionType==='discussion';
  const topic=plain(settings?.discussionTopic);
  if(!scene || !messages || !messages.some(message=>message.role==='user') && !(discussion && topic))
    throw classroomFailure('请打开要讨论的场景并输入问题。','CLASSROOM_STAGE_REQUEST',422);
  const {runPiDirectorLoop,getActionsForRole}=await import('./vendor/openmaic-director/director.cjs');
  const id=classroom.classroomId;
  const cast=stageClassroomAgents(classroom.agents).map(agent=>({...agent,
    allowedActions:getActionsForRole(agent.role),avatar:'',color:'#6745aa',isGenerated:true,boundStageId:id}));
  const agentIds=cast.map(agent=>agent.id);
  const incoming=input.directorState;
  const agentResponses=Array.isArray(incoming?.agentResponses)?incoming.agentResponses.flatMap(row=>{
    const speaker=roster.get(row?.agentId);
    return speaker && typeof row.contentPreview==='string' && Number.isSafeInteger(row.actionCount) && row.actionCount>=0
      ? [{agentId:speaker.id,agentName:speaker.name,contentPreview:row.contentPreview,actionCount:row.actionCount,whiteboardActions:[]}]
      : [];
  }):null;
  const body={
    messages,
    ...(agentResponses && {directorState:{agentResponses,
      ...(Number.isSafeInteger(incoming.turnCount) && incoming.turnCount>=0 && {turnCount:incoming.turnCount})}}),
    storeState:{mode:'playback',whiteboardOpen:false,currentSceneId:scene.id,
      stage:{...classroom.stage,languageDirective:'Use the language of the lesson and student question.',
        agentIds},
      scenes:classroom.scenes,
    },
    config:{agentIds,sessionType:discussion?'discussion':'qa',
      discussionTopic:topic,discussionPrompt:plain(settings?.discussionPrompt),
      triggerAgentId:agentIds.includes(settings?.triggerAgentId)?settings.triggerAgentId:undefined},
  };
  const writable=()=>!signal.aborted && !response.destroyed && !response.writableEnded;
  if(!writable())return;
  const transport=createDiscussionTransport(fetchImpl,signal);
  const model=await createDirectorLanguageModel({connection,signal,fetchImpl:transport.fetch,assertConnection});
  if(!writable())return;

  const send=async event=>{
    signal.throwIfAborted();
    if(!writable())return;
    const message=event.type==='done' && event.data?.agentHadContent===false
      ? {type:'error',data:{message:retryDiscussion}} : event;
    const chunk='data: '+JSON.stringify(message)+'\n\n';
    if(!response.write(chunk))await once(response,'drain',{signal});
  };
  response.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store','X-Accel-Buffering':'no'});
  response.flushHeaders();
  try {
    await runPiDirectorLoop({body,agentConfigs:cast,send,languageModel:model,
      thinkingConfig:{enabled:false},contextWindow:connection.contextWindow,maxOutputTokens:providerModelOutput(connection),abortSignal:signal,signal,
      enableWhiteboardTools:true,childRuntimeMode:'legacy'});
  } catch {
    if(writable())await send({type:'error',data:{message:retryDiscussion}});
  } finally {
    try {
      if(writable())response.end();
    } finally {
      // The Stage consumes the final event at EOF. The caller still owns
      // the room until the local provider response has finished cleaning up.
      await transport.close();
    }
  }
}
