import {memoryStudentPointer} from '../advisor-memory.mjs';
import {classroomExchangePage} from '../learning.mjs';
import {courseRoster} from './course-roster.mjs';
import {referencePrompt} from '../reader.mjs';
import {boardReferenceEvidence,historicalViewportHash,markImageBytes,savedViewportPng,teachingBoardEvidence} from '../board-history.mjs';
import {storedBoardReferences} from '../../public/board-reference.js';
import {evidencePath,fileImageMime,frozenAttachmentText,materialEvidencePath,readEvidenceBytes,verifyEvidenceFile} from '../submission-evidence.mjs';
import { courseGroupRuntime } from './course-groups.mjs';
import { selectionContext, projectCourseHandoff, projectLearningRecordMessages, selectedLearningRecords, forwardedNotesBefore, directAttachmentPrompt, localFileInstructions } from '../conversation-context.mjs';
import {teachingToolStream,visibleAssistantText} from './tool-notation.mjs';
import {toolOutcome} from './tool-outcomes.mjs';
import {guardLessonHelper,lessonHelperToolAllowed,mountLessonHelper} from './lesson-helper.mjs';
import {filterOpenMaicPrompts, filterOpenMaicSkillCatalog, mountOpenMaicBoard, openMaicBoardTools, openMaicToolAvailable} from './openmaic.mjs';
import {dismissNativeCards, nativeCardsFor, prepareQuestionAnswer, prepareViewAnswer, publicQuestion, publicView, questionFromCall, viewFromCall} from './native-cards.mjs';
import {mountNativeSecrets} from './native-secrets.mjs';
import {mountScheduleDelivery} from './schedule-delivery.mjs';
import {scheduledOrigin} from '../scheduled-turns.mjs';
import {agentAccessSettings, courseOnlyAgentAccess} from '../agent-access.mjs';
import {courseFileTools, courseFileViolation} from './course-file-policy.mjs';
import {currentToolHistory, groupFileTools, isRetiredTool, memoryTools, withoutRetiredToolSchemas, workspaceToolAllowed} from './tool-access.mjs';
import {capabilitySettings} from './capability-settings.mjs';
import {groupWorkRuntime} from './group-work.mjs';
import {nativeTeacherId,teacherBinding} from './native-ownership.mjs';
import {saveTeacherModel,teacherModelPreference} from './teacher-models.mjs';
import {directStudentMessage, installTeacherMemoryStorage, memoryWriteGuard, ownStudentQuotes, recallMemoryFiles, teacherMemoryPrompt, threadCurrentOfPart} from './teacher-memory.mjs';
import {nativeContinuityReceipts,withClassroomContinuityInstructions} from './classroom-continuity.mjs';
import {toolActivityTitle} from '../../public/agent-activity.js';
import { directoryEntries } from '../../public/material-index.js';
import { indexCourseWorkspace, courseMaterialsDirectory } from '../source-collections.mjs';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { bootUpstream, upstreamImport } from './bootstrap.mjs';
import { runtimeProvider } from '../connections.mjs';
import { modelCatalog, resolveModelSelection } from '../model-selection.mjs';
import {inDirectory, nativeSearchRestriction, readWorkspaceText, registerWorkspaceSkills, withWorkspaceInstructionScope, workspaceInstructionScope} from './workspace-discovery.mjs';
import { safeError } from '../config.mjs';
import {botHostUrl} from '../package-paths.mjs';
const {HANDOFF_ACK,SOURCE_KIND}=await import(new URL('constants.js',botHostUrl));

const MEMORY_TOOLS = new Set([...memoryTools,'read_own_chat','list_bots']);
const clip = (value, n=18000) => String(value??'').slice(0,n);
const json = value => JSON.stringify(value ?? null);
const messageText = m => typeof m?.content==='string'?m.content:(m?.text??'');
const aborted = signal => { if(signal?.aborted) throw signal.reason ?? new DOMException('已取消','AbortError'); };

export function keepNativeToolAvailable(options, projectToolUpdates) {
  if(options.provider!=='deepseek-official' || options.model!=='deepseek-flash' ||
    !options.toolHistory || !options.tools?.length)return options;
  const projection=projectToolUpdates(options.messages,options.tools,'addition-only',options.toolHistory);
  if(!projection.tools?.length || projection.tools.some(tool=>!tool.deferLoading))return options;

  // Native continuation can commit a tool-free handoff as the first header of
  // a new part. The additions in the next classroom turn would all be deferred.
  // Lift one tool already available to this request, keeping the other updates
  // and the committed session ledger intact.
  const first=options.tools.find(tool=>tool.name==='board_read')??options.tools[0];
  const {deferLoading:_,...eager}=first;
  const tools=options.tools.map(tool=>tool.name===eager.name?eager:tool);
  const toolHistory={...options.toolHistory,
    tools:[...options.toolHistory.tools.filter(tool=>tool.name!==eager.name),eager]};
  return {...options,tools,toolHistory};
}

export async function createRuntime({store,config={},pinnedKey}) {
  if (config.mock) return (await import('../mock-runtime.mjs')).createMockRuntime();
  const accessMode = agentAccessSettings(store).mode;
  const courseOnly = accessMode === courseOnlyAgentAccess;
  const upstream = await bootUpstream({...config,agentAccess:accessMode,teacherOnlyMemory:true,ownedWorkspaceDocuments:store.ownedWorkspaceDocuments,managedSchedule:!!config.enqueueScheduled,baseURL:config.baseUrl,home:join(config.dataDir??'runtime-data','harness')},pinnedKey);
  const {ctx,bots} = upstream;
  const {FileSystemSkillProvider}=await upstreamImport('@deepseek-ai/dsh-skill-filesystem');
  const llm=ctx.get('llm');
  const adapterStream=llm.adapterStream;
  llm.adapterStream=async function*(options,prepared){
      options.signal?.throwIfAborted();
      const run=runForSession(options.sessionId)??continuationTransport.getStore()?.sharedLearningRun;
      const share=!options.purpose && run?.sharedLearning?.();
      // DSH persists runtime context. Project private shares only after it assembles the request.
      const projected=options.messages.map(message=>filterOpenMaicSkillCatalog(message,openMaicAccess(run)));
      let messages=projectLearningRecordMessages(projected,share||undefined);
      if(!options.purpose && run?.authorizedHandoff)messages=projectCourseHandoff(messages,run.authorizedHandoff);
      if(!options.purpose && !run?.continuation && run?.nativeInstructions)
        messages=[...messages,run.nativeInstructions];
      // A fresh projection belongs to the outbound request, outside the
      // native Session's frozen system prompt and persisted message history.
      const turn=!options.purpose && memoryContext(options.sessionId);
      if(turn){
        const model=await ctx.llm.resolveModelInfo(options.provider,options.model).catch(()=>null);
        const usable=(model?.context?.contextWindow??81920)-(model?.defaultMaxTokens??0);
        const memory=await teacherMemoryPrompt(store,turn.scope,Math.max(256,Math.min(8000,Math.floor(usable*0.02))),
          {advisor:turn.advisor,dataDir:store.dataDir??config.dataDir})
          .catch(error=>{if(error.status===503)return '记忆正在保存。需要时可以重读。';throw error;});
        const at=messages.findLastIndex(message=>message.role==='system');
        if(at<0)system=[system,memory].filter(Boolean).join('\n\n');
        else {
          const message=messages[at];
          messages[at]={...message,content:[...message.content,{type:'text',text:memory}]};
        }
      }
      const room=bots.groupOwners.has(options.sessionId);
      yield* adapterStream.call(this,{...options,messages,toolHistory:currentToolHistory(options,{room})},prepared);
  };
  // Provider adapters append filesystem handles to image descriptions. An
  // isolated reply has no local file tools, so the transport must expose only
  // the image bytes and their display names, including during concurrent turns.
  const continuationTransport=new AsyncLocalStorage();
  const filesystem=ctx.get('fs');
  const hostPath=filesystem?.processPathFromHostPath;
  if(hostPath)filesystem.processPathFromHostPath=function(path){
    if(!continuationTransport.getStore())return hostPath.call(this,path);
  };
  async function* streamContinuation(options,sharedLearningRun) {
    const context={sharedLearningRun};
    const iterator=continuationTransport.run(context,()=>ctx.llm.stream(options)[Symbol.asyncIterator]());
    try{
      for(;;){
        const {done,value}=await continuationTransport.run(context,()=>iterator.next());
        if(done)return;
        yield value;
      }
    }finally{
      await continuationTransport.run(context,()=>iterator.return?.());
    }
  }
  const nativeSecrets=mountNativeSecrets(bots);
  installTeacherMemoryStorage(bots);
  const provider=runtimeProvider(config);
  const catalog=modelCatalog(config);
  function lessonModel(selection,options) {
    const {model,effort}=resolveModelSelection(config,selection,options);
    const info=catalog.find(entry=>entry.id===model);
    const route={provider,model,...(effort?{reasoningEffort:effort}:{})};
    return {route,supportsImages:info.supportsImages};
  }
  function managedDefault(bot) {
    const id=nativeTeacherId(bot);
    if(!id)return;
    let teacher;
    try { teacher=store.getTeacher?.(id); }
    catch(error) { if(error.code!=='TEACHER_NOT_FOUND')throw error; }
    if(teacher && teacherBinding(bots.state,teacher).bot===bot)
      return lessonModel(teacherModelPreference(config,teacher,bot),{fallback:true}).route;
  }
  const nativeDesiredModel=bots.desiredModel.bind(bots), nativeDesiredEffort=bots.desiredEffort.bind(bots);
  bots.desiredModel=async bot=>{
    const route=managedDefault(bot);
    return route ? route.provider+'/'+route.model : nativeDesiredModel(bot);
  };
  bots.desiredEffort=async (bot,ref)=>{
    const route=managedDefault(bot);
    return route && ref===route.provider+'/'+route.model ? route.reasoningEffort : nativeDesiredEffort(bot,ref);
  };
  const roomModels=new Map();
  const roomFilesFor = id => {
    const owner=bots.groupOwners.get(id);
    return owner && bots.mentoryGroupScopes.get(owner.roomId)?.files?.(owner);
  };
  // DS Bot normally seeds a new group-member session with an excerpt of its
  // private chat. Course rooms start from their shared course record instead.
  bots.ownChatBrief=async()=>undefined;
  const active = new Map();
  const activeByBot = new Map();
  const continuationSessions = new Set(store.getContinuationSessions?.());
  const runForSession = id => {
    if(active.has(id))return active.get(id);
    const bot=bots.botOf(bots.chatOwners.get(id));
    const run=bot && activeByBot.get(bot.id);
    if(run && threadCurrentOfPart(bot,run.sessionId)===id)return run;
  };
  const manualRollovers = new Map();
  function routeForSession(id) {
    const owner=bots.groupOwners.get(id);
    if(owner)return roomModels.get(owner.roomId);
    const run=runForSession(id);
    if(run)return run.route;
    const bot=bots.botOf(bots.chatOwners.get(id));
    const maintenance=bot && manualRollovers.get(bot.id);
    if(maintenance && (id===maintenance.sessionId || threadCurrentOfPart(bot,maintenance.sessionId)===id))return maintenance.route;
  }
  // A native handoff creates a fresh Session with the Bot's default settings.
  // Once DS Bot attaches its owner, apply the active conversation's route
  // before it can consume the handoff. This is Session-local, including rooms.
  // The pinned DS Bot injects its own profile into every member session.
  // A managed room uses its public teaching identity and shared course rules.
  const publicRoomProfiles=new WeakSet();
  const resolveAgent=bots.resolveAgent.bind(bots);
  bots.resolveAgent=async (...args)=>{
    const agent=await resolveAgent(...args);
    const route=agent && routeForSession(agent.id);
    if(route)agent.model.select(route);
    if (agent && ctx.permissionPresets) {
      const room = bots.groupOwners.has(agent.id) || bots.roomOf(agent.id);
      if (room || bots.isBotSession(agent.id)) {
        const files=room && roomFilesFor(agent.id);
        const mode = files && accessMode!=='read-only' ? 'workspace-write'
          : room || runForSession(agent.id)?.delegation ? 'read-only' : accessMode;
        ctx.permissionPresets.set(agent.session,mode);
        if(files && ctx.workingDirectory.get(agent.session)!==files.workDir)
          await ctx.workingDirectory.set(agent,files.workDir);
      }
    }
    const owner=agent && bots.groupOwners.get(agent.id);
    const bot=agent && bots.botOf(owner?.botId ?? bots.selfOf(agent.id));
    if (owner && bot?.mindalongTeacherId && !publicRoomProfiles.has(agent)) {
      publicRoomProfiles.add(agent);
      agent.ctx.systemPrompt.section({name:'bot-identity',order:640,interpolate:false,text:()=>{
        const teacher=store.getTeacher(bot.mindalongTeacherId);
        return [teacher.name,teacher.description].filter(Boolean).join('\n');
      }});
    }
    if (!owner && bot?.mindalongTeacherId && bot.workDir) upstream.setWorkspaceBoundary?.(agent.session,bot.workDir);
    return agent;
  };
  const relay=bots.teamTools.find(tool=>tool.name==='group_relay');
  const groupWork = groupWorkRuntime(bots,store);
  function memoryContext(id) {
    const owner=bots.groupOwners.get(id);
    if(owner){
      const binding=bots.mentoryGroupScopes.get(owner.roomId)?.memory;
      const room=bots.roomOf(owner.roomId),round=binding && bots.roomProgress.get(binding.runId);
      if(!round?.userMessage || round.roomId!==owner.roomId || round.abort?.signal.aborted ||
        binding.signal?.aborted || !room?.members.includes(owner.botId) || room.sessions?.[owner.botId]!==id ||
        !round.started?.some(turn=>turn.botId===owner.botId && turn.sessionId===id) ||
        !round.slots?.some(slot=>slot.id===owner.botId && slot.status==='speaking' && !slot.by && !slot.fromBot))return;
      return {...binding,scope:{kind:'group',roomId:owner.roomId}};
    }
    const run=runForSession(id),bot=bots.botOf(bots.selfOf(id));
    if(!run?.runId || run.delegation || run.continuation || run.signal?.aborted || nativeTeacherId(bot)!==run.teacherId)return;
    return {runId:run.runId,teacherId:run.teacherId,messageId:run.messages.at(-1)?.id,
      scope:{kind:'bot',botId:bot.id},advisor:run.teacherId==='advisor' && bots.isMain(bot.id)};
  }
  function memoryStudent(turn){
    const run=turn.runId && store.getRun?.(turn.runId);
    if(run?.status!=='running' || run.teacherId!==turn.teacherId || run.userMessageId!==turn.messageId)return;
    const message=store.getMessage(turn.teacherId,run.userMessageId);
    return directStudentMessage(message)?message:undefined;
  }
  async function memoryScope(raw,turn,student,write){
    const group=turn.scope.kind==='group';
    if(raw===undefined || raw.trim()==='')return write?(group?'group':'own'):undefined;
    const value=raw.trim();
    switch(value.toLowerCase()){
      case 'own': case 'me': case 'mine': case 'self': case 'your': case 'yours': case '自己': case '我':
        if(group)throw Error('群聊只使用群记忆或全队共享记忆。个人记忆请回原私聊。');
        return 'own';
      case 'group': case 'this group': case '群': case '本群': case '群聊':
        if(!group)throw Error('群记忆只在该群里使用。');
        return 'group';
      case 'team': case '团队': case '共享':
        if(write && !turn.advisor)throw Error('只有班主任可以修改全队记忆。');
        return 'team';
    }
    if(!turn.advisor || !student)throw Error('只有班主任可以操作学生本轮点名的另一位老师的记忆。');
    const targets=store.getState().teachers.filter(teacher=>teacher.id!=='advisor' &&
      student.contextReferences?.some(ref=>ref.type==='teacher' && ref.id===teacher.id));
    const matched=targets.filter(teacher=>[teacher.id,teacher.name,teacherBinding(bots.state,teacher).bot?.id,
      teacherBinding(bots.state,teacher).bot?.name].includes(value));
    if(matched.length!==1)throw Error('请在本轮消息里点名一位明确的老师，再操作这位老师的记忆。');
    const target=matched[0];
    const {bot}=await ensureTeacher(target,target.courseId?store.getCourse(target.courseId):undefined);
    return bot.id;
  }
  for(const tool of bots.teamTools.filter(t=>MEMORY_TOOLS.has(t.name))){
    const personal=memoryTools.has(tool.name);
    if(tool.name==='list_bots')tool.description+=' In a Mentory course group, only list current room members. Use a display name to find all matches, or a teacher ID or returned mention to find one teacher.';
    if(personal){
      tool.parameters=structuredClone(tool.parameters);
      tool.parameters.properties.scope.description=tool.name==='recall'
        ? '私聊可读个人和团队；课程群可读本群和团队。班主任可以读取学生本轮点名的老师的记忆。'
        : '省略时私聊写个人，群聊写本群。全队只能由班主任写入。班主任可以修改学生本轮点名的老师的记忆。';
    }
    const execute=tool.execute.bind(tool);
    tool.execute=async(args,exec)=>{
      const id=exec.agent?.id,owner=bots.groupOwners.get(id),run=runForSession(id);
      if(personal){
        const turn=memoryContext(id);
        if(!turn)throw Error('这次会话没有可用的记忆权限。');
        const write=tool.name!=='recall';
        const student=memoryStudent(turn);
        if(write && !student)throw Error('记忆的修改需要来自这次对话的学生消息。');
        const {scope:requestedScope,...nativeArgs}=args;
        const scope=await memoryScope(requestedScope,turn,student,write);
        if(args.always===true && scope!=='team')throw Error('总是显示只适用于全队记忆。');
        exec.signal?.throwIfAborted();
        if(write && tool.name==='remember'){
          const guardScope=scope==='team'?{kind:'team'}:scope==='own'||scope==='group'?turn.scope:{kind:'bot',botId:scope};
          const guarded=await memoryWriteGuard(store,guardScope,nativeArgs);
          if(guarded.error)throw Error(guarded.error);
          if(guarded.replace!==undefined)nativeArgs.replace=guarded.replace;
        }
        try{
          return execute(scope===undefined?nativeArgs:{...nativeArgs,scope},{
            ...exec,
            ...(write?{mentoryMemorySource:{source:memoryStudentPointer(turn.teacherId,student.id)}}:{
              mentoryRecallScope:source=>turn.scope.kind!=='group' || source.kind!=='bot',
              mentoryRecallFiles:(source,day)=>recallMemoryFiles(store,source,day),
            }),
          });
        }catch(error){
          if(error?.code==='memory/no-match' && nativeArgs.replace!==undefined){
            const next=new Error(String(error.message)+'\n订正没有生效。请先 recall 核对当前记忆原文，用与文件一致的原文订正，或用 forget 删除旧条目。不要用新增代替订正。');
            next.code=error.code;
            throw next;
          }
          throw error;
        }
      }
      if(owner){
        if(tool.name==='list_bots')return groupWork.listMembers(args,exec.agent);
        return '请使用当前群聊记录和课程共享资料。';
      }
      if(!run || run.delegation)throw Error('个人档案和教师目录仅供老师与学生直接交谈时使用。');
      if(tool.name!=='read_own_chat')return execute(args,exec);
      const quotes=ownStudentQuotes(store,bots.botOf(bots.selfOf(id)),args);
      if(String(args.around||'').startsWith('student:'))return quotes||'没有找到这条学生原话。';
      const result=await execute(args,exec);
      return quotes?result+'\n\n学习空间中可回跳的学生原话：\n'+quotes:result;
    };
  }
  const ensuring = new Map();
  const maintenance = new Set();
  const shutdown = new AbortController();
  let closing=false,closePromise;
  const defer = () => new Promise(resolve=>setImmediate(resolve));
  const openMaicAccess = run => ({board:!!run?.writeWidget, remote:!!config.openMaic && !!run?.remoteClassroom});
  const blockedTool=isRetiredTool;
  const workspaceMutationTools=new Set(['bash','write','edit','apply_patch']);
  function allowsTool(id, name) {
    if(blockedTool(name))return false;
    const helper=lessonHelperToolAllowed(id,name);
    if(helper!==undefined)return helper;
    if(memoryTools.has(name)){
      const turn=memoryContext(id);
      if(!turn || name!=='recall' && !memoryStudent(turn))return false;
    }
    const run = runForSession(id);
    if(continuationSessions.has(id))return run?.privateTools.has(name)===true;
    const room = bots.groupOwners.has(id) || bots.roomOf(id);
    if (!openMaicToolAvailable(name,openMaicAccess(run))) return false;
    if (!room && !run && !bots.isBotSession(id)) return !courseOnly || name === 'structured_output';
    const roomFiles=room && groupFileTools.has(name) && roomFilesFor(id);
    if (courseOnly && !run && !roomFiles && courseFileTools.has(name)) return false;
    return workspaceToolAllowed(name,{room,roomFiles,mode:accessMode,delegated:!!run?.delegation,delegateSkills:!!run?.mountSkills,privateTools:run?.privateTools});
  }
  const detachToolGuard = ctx.tools.guard(exec => {
    if(blockedTool(exec.name))return '当前对话无法使用此工具，请根据原问题继续。';
    const id = exec.agent?.id;
    if (!id) return courseOnly && courseFileTools.has(exec.name) ? '没有可用的课程工作目录。' : undefined;
    if (!allowsTool(id,exec.name)) return '此工具超出当前对话允许的范围。';
    if(lessonHelperToolAllowed(id,exec.name))return guardLessonHelper(exec);
    const run=runForSession(id);
    if(!courseOnly && !attachmentWorkspace(run,exec) && run?.searchScope && ['grep','glob'].includes(exec.name)){
      const {dataDir,courseDir}=run.searchScope;
      const reason=nativeSearchRestriction(exec.arguments,ctx.workingDirectory.get(exec.agent.session),dataDir,courseDir);
      if(reason)return reason;
    }
    return groupWork.guard(exec);
  });
  async function copyPresentedFiles(execution, next, run) {
    const result = await next();
    if (execution.name === 'present' && result.isError === false && run?.deliverFile) {
      for (const file of result.value.files) {
        execution.signal.throwIfAborted();
        await run.deliverFile({path:file.path,description:file.description},execution);
      }
    }
    return result;
  }
  function attachmentWorkspace(run,{name,arguments:args}){
    const handoff=run?.fileScope;
    if(!handoff)return;
    const fileTool=['read','read_image','write','edit'].includes(name);
    const path=name==='bash' ? args.workdir : fileTool ? args.file_path : ['grep','glob'].includes(name) ? args.path : undefined;
    if(typeof path==='string' && isAbsolute(path) &&
        (inDirectory(handoff.directory,path) || ['read','read_image'].includes(name) && path===handoff.file.path))
      return handoff;
  }
  const courseFileDispatches = new Map();
  const workspaceIndexReceipts = new WeakMap();
  const detachCourseCommandReceipt = ctx.on('tools/post-execute',async (execution,result,next)=>{
    const decision = await next();
    const value = result.value;
    if(decision.kind!=='accept' || Object.hasOwn(decision,'value'))return decision;
    const indexed=workspaceIndexReceipts.get(execution);
    if(indexed)return {...decision,content:[...(decision.content ?? result.content),indexed]};
    if ((courseOnly || attachmentWorkspace(runForSession(execution.agent?.id),execution)) && execution.name === 'bash' &&
        toolOutcome(execution.name,result).reason === 'command-exit' &&
        /no such file or directory|FileNotFoundError/i.test(value?.stderr?.text ?? '')) {
      return {...decision,content:[...(decision.content ?? result.content),{type:'text',
        text:'仅课程目录可读写：课程外路径已隔离，命令也会用同样的错误报告本课中不存在的文件。'}]};
    }
    return decision;
  });
  const detachFileDispatch = ctx.on('tools/execute',async (execution,next)=>{
    const run = runForSession(execution.agent?.id);
    const inRoom=bots.groupOwners.has(execution.agent?.id) && groupFileTools.has(execution.name);
    const handoff=attachmentWorkspace(run,execution);
    const courseId=handoff?.courseId??run?.workspaceCourse;
    const scoped=inRoom || (courseOnly || handoff) && courseFileTools.has(execution.name);
    const index=courseId && workspaceMutationTools.has(execution.name);
    if(!scoped && !index)return copyPresentedFiles(execution,next,run);
    // File tools that share a course serialize path checks, dispatch and indexing.
    const root = inRoom ? roomFilesFor(execution.agent.id)?.workDir : handoff?.directory ?? run?.workDir;
    const dispatchRoot=handoff?.workDir??root;
    const task = (courseFileDispatches.get(dispatchRoot) ?? Promise.resolve()).then(async()=>{
      execution.signal.throwIfAborted();
      const {name,arguments:args,agent}=execution;
      if(!scoped){
        const result=await copyPresentedFiles(execution,next,run);
        await indexWorkspaceResult(execution,result,courseId);
        return result;
      }
      const files=inRoom && roomFilesFor(agent.id);
      if(inRoom && !files)throw Error('只有本群当前成员可以使用群消息里的文件。');
      let readOnlyFiles=files ? await files.inputs(name,args,execution.signal) : undefined;
      if(handoff){
        if(store.getCourse(handoff.courseId).archived)throw Error('这门课已归档。');
        // Use the same verified, single-file sandbox mount as group inputs.
        const file=handoff.file;
        readOnlyFiles=[];
        if(name==='bash' || ['read','read_image'].includes(name) && args.file_path===file.path){
          const verified=await verifyEvidenceFile(store.dataDir,file.path,file.sha256);
          if(verified.problem)throw Error('原消息附件：'+verified.problem+'。');
          readOnlyFiles.push(file.path);
        }
        if(await realpath(handoff.workDir)!==handoff.workDir)throw Error('课程工作目录已变化。');
        await mkdir(root,{recursive:true});
      }
      const reason = courseFileViolation(root,name,args,readOnlyFiles) ||
        (!handoff && ctx.workingDirectory.get(agent.session)!==root && '当前会话的工作目录已变更，请重新进入课程。') ||
        (!handoff && run?.searchScope && ['grep','glob'].includes(name) &&
          nativeSearchRestriction(args,root,run.searchScope.dataDir,run.searchScope.courseDir));
      if (reason) throw Error(reason);
      if(!handoff)upstream.setWorkspaceBoundary(agent.session,root,readOnlyFiles);
      const dispatch=()=>copyPresentedFiles(execution,next,files??run);
      const result=await (handoff ? upstream.withWorkspaceBoundary(agent.session,root,readOnlyFiles,dispatch) : dispatch());
      if(handoff && name==='bash' && result.value?.kind==='promoted'){
        // Keep the native job and its single-file mount inside this tool call.
        const {jobId,timeoutMs}=result.value;
        const jobs=ctx.get('jobs');
        const reason='资料命令超时，已停止。';
        jobs.kill(jobId,agent.id,reason);
        let view;
        do {view=await jobs.wait(jobId,timeoutMs,agent.id);}
        while(view.status==='running' || view.status==='stopping');
        jobs.remove(jobId,agent.id);
        throw Error(reason);
      }
      if(index)await indexWorkspaceResult(execution,result,courseId);
      return result;
    });
    const tail = task.then(()=>{},()=>{});
    courseFileDispatches.set(dispatchRoot,tail);
    try { return await task; }
    finally { if (courseFileDispatches.get(dispatchRoot)===tail) courseFileDispatches.delete(dispatchRoot); }
  });
  async function indexWorkspaceResult(execution,result,courseId){
    const {name,signal}=execution;
    if(toolOutcome(name,result).status!=='completed')return;
    const indexed=await indexCourseWorkspace(store,courseId,signal);
    if(indexed && !indexed.duplicate){
      workspaceIndexReceipts.set(execution,{type:'text',text:'本课资料已更新。文件数：'+indexed.count+'，跳过：'+indexed.skipped+'。'});
    }
  }
  // DSH takes an immutable snapshot of tool admission for each model step.
  const resolveToolSet=ctx.tools.resolve;
  ctx.tools.resolve=async function(context){
    context.signal.throwIfAborted();
    const id=context.agent.id;
    const run=runForSession(id);
    run?.mount?.(context.agent);
    const selection=await resolveToolSet.call(this,context);
    return {dispose:selection.dispose,view(scope){
      const view=selection.view(scope);
      if(!run || run.delegation){
        for(const name of MEMORY_TOOLS) {
          if(bots.groupOwners.has(id) && (name==='list_bots' || memoryTools.has(name)))continue;
          view.delete(name);
        }
      }
      for(const name of view.keys())if(!allowsTool(id,name))view.delete(name);
      return view;
    }};
  };
  const originalAssemble=bots.assembleLlm;
  bots.assembleLlm=options=>{
    const run=runForSession(options.sessionId);
    const signals=[shutdown.signal,...(options.signal?[options.signal]:[]),...(run?.signal?[run.signal]:[])];
    // DS Bot normally asks its handoff writer for 'off'. A bounded summary
    // follows the same conversation and reasoning choice as the lesson.
    const route=routeForSession(options.sessionId);
    const classroom=run && !run.delegation && !run.continuation && !bots.groupOwners.has(options.sessionId);
    const request=classroom?withClassroomContinuityInstructions(options):options;
    return originalAssemble({...request,...route,signal:AbortSignal.any(signals)});
  };
  const contextLift = ctx.systemPrompt.context({name:'mentory-current-lesson',order:100,interpolate:false,required:true,text:context=>runForSession(context.agent?.id)?.context?.()??''});
  const bridgeLift = ctx.on('system-prompt/assemble',async (assembly,context,next)=>{
    const agent=context.agent, run=runForSession(agent?.id);
    if(run?.continuation)return {sections:[],contexts:[],variables:{}};
    if(run&&agent)run.mount?.(agent);
    const presentation = await next();
    const sections=filterOpenMaicPrompts(presentation.sections,openMaicAccess(run));
    presentation.sections=agent ? sections.filter(section=>!section.name.startsWith('tool:') || allowsTool(agent.id,section.name.slice(5))) : sections;

    return presentation;
  });
  const {createUserMessage,textOnlyImageText,projectToolUpdates}=await upstreamImport('@deepseek-ai/dsh-llm');
  const continuationInput=(run,message)=>message.source?.kind==='user' && message.source.rpcId===run.continuation.sourceMessageId;
  const continuationHistory=(run,message)=>continuationInput(run,message)||message.source?.kind==='mindalong-board-history'
    || message.role==='assistant'||message.role==='tool';
  const continuationPreStep=ctx.on('agent/pre-step',async ({agent},next)=>{
    const run=runForSession(agent.id), decision=await next();
    if(run?.continuation && decision.kind!=='reject')
      return {...decision,messages:decision.messages.filter(message=>continuationHistory(run,message))};
    return decision;
  },{prepend:true});
  const instructionPreStep=ctx.on('agent/pre-step',async ({agent,signal},next)=>{
    const run=runForSession(agent.id);
    const scope=run?.instructionScope;
    const decision=await withWorkspaceInstructionScope(scope,signal,next);
    if(decision.kind==='reject')return decision;
    const messages=decision.messages.filter(message=>message.source.kind!=='agent-instructions');
    if(scope){
      // A native baseline belongs to this step. Keeping it out of the canonical
      // transcript prevents old files from reappearing after scope changes.
      run.nativeInstructions=decision.messages.findLast(message=>
        message.source.kind==='agent-instructions' && message.source.baseline===true);
      run.reportInstructions?.(run.nativeInstructions?.source);
      run.reportInstructions=undefined;
    }
    return messages.length===decision.messages.length ? decision : {...decision,messages};
  },{prepend:true});
  // DS Bot otherwise asks a second model to describe images, even on room
  // posts with a vision-capable teacher. A conversation uses its selected
  // model. Keep filenames in the room transcript and originals in the Session.
  bots.imagesForGroup=async images=>images.map(ref=>'[附图 '+JSON.stringify(ref.name??'图片')+']');
  const textOnlyRoutes=new Set(catalog.filter(entry=>!entry.supportsImages).map(entry=>entry.id));
  const imageProjection=ctx.on('llm/stream',async function*(options,next){
    if(options.provider!==provider || !textOnlyRoutes.has(options.model) || !options.messages.some(m=>m.content?.some(b=>b.type==='image'))){
      yield*next();return;
    }
    const messages=options.messages.map(message=>{
      if(!message.content.some(b=>b.type==='image'))return message;
      return {...message,content:message.content.map(block=>block.type==='image'
        ? {type:'text',text:[block.attachment.name && JSON.stringify(block.attachment.name),textOnlyImageText(block.attachment)].filter(Boolean).join(' ')}
        : block)};
    });
    yield*ctx.llm.stream({...options,messages});
  },{prepend:true});
  const pageImageDelivery = (supportsImages,exec) => supportsImages ? async ({data,name,caption})=>{
    exec.signal?.throwIfAborted();
    if(data.length>ctx.attachments.imageLimits.maxImageBytes)return false;
    const attachment=await ctx.attachments.saveImage({data,mediaType:'image/png',name});
    exec.signal?.throwIfAborted();
    exec.deferContext(createUserMessage({source:{kind:'mindalong-material-page'},content:[
      {type:'text',text:caption},{type:'image',attachment},
    ]}));
    return true;
  } : undefined;
  const toolAvailabilityCalls=new WeakSet();
  const removeStream = ctx.on('llm/stream',async function* (options,next) {
    const tools=withoutRetiredToolSchemas(options);
    if(tools!==options){yield*ctx.llm.stream(tools);return;}
    const run = runForSession(options.sessionId);
    // The reconstructed continuation reenters without a native session ID.
    if(config.requiresClassroomConsent?.() && !run?.continuation && !continuationTransport.getStore())
      throw Error('课堂内容尚未获准发送到当前模型连接。');
    if(toolAvailabilityCalls.has(options)){yield*next();return;}
    if(continuationSessions.has(options.sessionId) && !run?.continuation)
      throw Error('独立续答已结束，请从学生原消息重新开始。');
    const route=routeForSession(options.sessionId);
    if(route && (options.provider!==route.provider || options.model!==route.model || route.reasoningEffort && options.reasoningEffort!==route.reasoningEffort)){
      if(!options.purpose)throw Error('课堂请求使用的模型或思考强度与本轮选择不一致，请重试。');
      yield*ctx.llm.stream({...options,...route});
      return;
    }
    const streamWithTools=()=>{
      if(run?.continuation){
        // A provider may use the Session id to attach the full native event log.
        // The isolated request sends its own admitted transcript and prompt.
        const messages=options.messages.filter(message=>continuationHistory(run,message));
        if(!messages.some(message=>continuationInput(run,message)))throw Error('找不到这次续答的原提交，请重新打开原消息。');
        const {sessionId,toolHistory,...request}=options;
        return streamContinuation({...request,messages,system:run.context(),
          tools:options.tools?.filter(tool=>run.privateTools.has(tool.name))});
      }
      const restored=run ? keepNativeToolAvailable(options,projectToolUpdates) : options;
      if(restored===options)return next();
      toolAvailabilityCalls.add(restored);
      return ctx.llm.stream(restored);
    };
    let normal=streamWithTools;
    if(run?.rejectedToolInputs && !options.purpose){
      const rejected=new Map();
      run.rejectedToolInputs.set(options.sessionId,rejected);
      normal=()=>teachingToolStream(streamWithTools(),rejected,{deepSeekMessages:options.provider==='deepseek-official'});
    }
    const owner = bots.selfOf(options.sessionId);
    const roomId = bots.groupOwners.get(options.sessionId)?.roomId ?? bots.pastOwners.get(options.sessionId)?.roomId;
    const room = roomId && bots.roomOf(roomId);
    // After a hard stop the native host may wake a queued private delivery.
    // Only the product can retry it with the original audience and tools.
    const rolloverId = manualRollovers.get(owner)?.sessionId;
    const rolling = rolloverId && (rolloverId===options.sessionId || threadCurrentOfPart(bots.botOf(owner),rolloverId)===options.sessionId);
    if(owner && !run && !rolling && !room?.mentoryManaged)
      throw Error('这次对话已中断，请从原消息重试。');
    const ownedRequest=!options.purpose && run?.ownsNativeTurn?.(options.sessionId);
    if (ownedRequest) {
      const images=options.messages.reduce((n,m)=>n+(m.content??[]).filter(b=>b.type==='image'&&!b.offloaded).length,0);
      run.onEvent?.({type:'status',status:'request',model:options.model,reasoningEffort:options.reasoningEffort,sessionId:options.sessionId,nativeImages:images,tools:(options.tools??[]).map(t=>t.name)});
    }
    let releaseAux;
    let streamedText = '';
    if(run&&options.purpose){run.auxiliary ??= new Set();const pending=new Promise(resolve=>{releaseAux=resolve;});run.auxiliary.add(pending);const release=releaseAux;releaseAux=()=>{run.auxiliary.delete(pending);release();};}
    const trackUsage=values=>{for(const [k,v] of Object.entries(values||{}))if(typeof v==='number')run.usage[k]=(run.usage[k]??0)+v;};
    try {for await(const chunk of normal()) {
      if(ownedRequest) {
        if(chunk.type==='text-delta') {
          streamedText+=chunk.text;
          const visible=visibleAssistantText(streamedText,{streaming:true});
          if(visible && !HANDOFF_ACK.startsWith(visible.trim())){
            const text=[run.texts.join('\n\n'),visible].filter(Boolean).join('\n\n');
            if(text!==run.preview){
              run.preview=text;
              run.onEvent?.({type:'delta',text,replace:true});
            }
          }
        }
        if(chunk.type==='usage')trackUsage(chunk.usage);
      }
      yield chunk;
    }} finally {releaseAux?.();}
  });
  async function ensureTeacher(teacher,course) {
    if(ensuring.has(teacher.id))return ensuring.get(teacher.id);
    const pending=resolveTeacher(teacher,course).finally(()=>ensuring.delete(teacher.id));
    ensuring.set(teacher.id,pending);return pending;
  }
  async function resolveTeacher(teacher,course) {
    await bots.load();
    teacher=store.getTeacher?.(teacher.id)??teacher;
    let {bot,conflict}=teacherBinding(bots.state,teacher);
    if(conflict)throw Object.assign(Error('未能确认这位老师的原有会话归属。'),{status:409,code:'TEACHER_BINDING_UNCONFIRMED'});
    const dataDir=resolve(store.dataDir??config.dataDir??'runtime-data');
    const directory=course?.workDir??resolve(dataDir,'headteacher');
    await mkdir(directory,{recursive:true});
    const workDir=await realpath(directory);
    if (courseOnly) {
      const workspace=await realpath(dataDir);
      const expected=resolve(workspace,relative(dataDir,directory));
      if (!inDirectory(workspace,expected) || workDir!==expected) {
        throw Error('仅课程目录可读写：老师的工作目录必须位于当前学习空间内，并使用实际目录。');
      }
    }
    const binding='[mindalong-teacher-id:'+teacher.id+']';
    const instructions = botInstructions(teacher);
    if(!bot) {
      // Upstream uses globally unique mention names. Students may use the same
      // display name even within one course, and may rename a teacher later.
      const rosterName=course ? '课程成员-'+createHash('sha256').update(teacher.id).digest('hex').slice(0,24) : teacher.name??'学习老师';
      bot = await bots.createBot({name:rosterName,role:teacher.role??(course?'长期学科私教':'学习班主任'),instructions,main:teacher.id==='advisor'||teacher.id==='headteacher'||teacher.kind==='headteacher'||teacher.type==='headteacher',workDir,pickModel:true});
      bot.mindalongTeacherId=teacher.id;
      delete bot.kickoff;
      await saveTeacherModel(bots,config,teacher,bot);
      await store.updateTeacher(teacher.id,{runtimeBotId:bot.id,upstreamSessionId:bots.chatOf(bot.id)});
    } else {
      // A restored learning space can have a new root. Preserve the Bot and its
      // original conversation while correcting the saved folder for later parts.
      const previousDirectory=bot.workDir;
      const previousBinding=bot.mindalongTeacherId;
      bot.workDir = workDir;
      bot.mindalongTeacherId=teacher.id;
      // Only update the public name of a Mentory-managed DS Bot profile.
      // User-authored native profile instructions remain on the same Bot.
      const existing=bot.instructions?.split('\n') ?? [];
      if(existing[1]===binding && existing[0]!==instructions.split('\n')[0]){
        const updated=[instructions.split('\n')[0],...existing.slice(1)].join('\n');
        await bots.updateBot(bot.id,{instructions:updated},bot.id,bots.chatOf(bot.id));
      }else if(previousDirectory!==workDir || previousBinding!==teacher.id)await bots.save();
      await saveTeacherModel(bots,config,teacher,bot);
      if(teacher.runtimeBotId!==bot.id || teacher.upstreamSessionId!==bots.chatOf(bot.id))
        await store.updateTeacher(teacher.id,{runtimeBotId:bot.id,upstreamSessionId:bots.chatOf(bot.id)});
    }
    const sessionId=bots.chatOf(bot.id);
    const agent=await bots.resolveAgent(sessionId);
    upstream.setWorkspaceBoundary?.(agent.session,workDir);
    if (ctx.workingDirectory.get(agent.session) !== workDir) {
      await ctx.workingDirectory.set(agent,workDir);
      await ctx.sessions.flush(agent.session);
    }
    return {bot,agent,sessionId};
  }
  async function runTurn({teacher,course:providedCourse,messages=[],board,submission,signal,onEvent=()=>{},tools=[],runId,delegation,authorizedHandoff,continuation,verifiedImages,modelSelection}) {
    const selected=modelSelection===undefined ? undefined : lessonModel(modelSelection);
    const handoff=delegation?.kind==='course-handoff';
    if(continuation && !Array.isArray(verifiedImages))throw Error('续答缺少已核对的原提交图片范围。');
    if(closing)throw new Error('运行层正在关闭，请重新启动后继续。');
    signal=signal?AbortSignal.any([signal,shutdown.signal]):shutdown.signal;
    aborted(signal);
    let sender;
    if(delegation){
      const from=store.getTeacher?.(delegation.fromTeacherId);
      const valid=handoff ? authorizedHandoff?.messageId===delegation.sourceMessageId && from?.role==='tutor' &&
        teacher.role==='tutor' && from.id!==teacher.id && from.courseId===delegation.courseId && teacher.courseId===delegation.courseId
        : delegation.kind==='advisor-request'
        ? from?.courseId && from.role!=='group' && teacher.id==='advisor'
        : from?.id==='advisor' && teacher.courseId && teacher.role!=='group';
      if(!valid)throw new Error(handoff?'找不到对应的同课授权。':'这次委派需要在班主任和已有的学科私教之间办理。');
      sender=await ensureTeacher(from,from.courseId?store.getCourse(from.courseId):undefined);
    }
    const teacherCourse = continuation ? providedCourse
      : teacher.courseId ? store.getCourse?.(teacher.courseId) ?? providedCourse : null;
    let {bot,agent,sessionId}=await ensureTeacher(teacher,teacherCourse);
    const {route,supportsImages}=selected ?? lessonModel(teacherModelPreference(config,teacher,bot),{fallback:true});
    const course = teacherCourse;
    const continuityReceipts=!delegation && !continuation && teacher.role!=='group' && nativeContinuityReceipts(ctx,teacher.id,signal);
    if(activeByBot.has(bot.id)||manualRollovers.has(bot.id)||agent.status!=='idle') throw new Error('这位老师仍在处理上一轮，请等待或取消后再发送。');
    let done;const finished=new Promise(resolve=>{done=resolve;});
    const run={runId,teacherId:teacher.id,onEvent,signal,delegation,continuation,route,messages,workDir:bot.workDir,sessionId:delegation||continuation?undefined:sessionId,memoryQuery:messageText(messages.at(-1)),usage:{},texts:[],preview:'',scoped:new Set(),context:()=>'',finished,done,views:[],secretRequests:[]};
    if(course && !delegation && !continuation && accessMode!=='read-only')run.workspaceCourse=course.id;
    run.writeWidget = !delegation && !continuation && tools.find(tool=>tool.name==='board_widget')?.execute;
    run.remoteClassroom = !delegation && !continuation && /在线课堂|远程课堂|online openmaic classroom/i.test(run.memoryQuery);
    run.deliverFile = !delegation && !continuation && tools.find(tool=>tool.name==='deliver_file')?.execute;
    run.privateTools = new Set(tools.map(tool=>tool.name));
    if (!continuation && !handoff && delegation?.kind !== 'advisor-request') run.privateTools.add('delegate_task');
    if (run.writeWidget) for (const name of openMaicBoardTools) run.privateTools.add(name);
    if (run.remoteClassroom) run.privateTools.add('openmaic_generate');
    if(course && !delegation && !continuation && teacher.role!=='group')run.rejectedToolInputs=new Map();
    run.syncPreview=()=>{
      const text=run.texts.join('\n\n');
      if(run.preview===text)return;
      run.preview=text;
      onEvent({type:'delta',text,replace:true});
    };
    activeByBot.set(bot.id,run);
    // A consultation has its own native thread on the real teacher. DSH can
    // retry, compact and hand off this thread without seeing the private lesson.
    let requestThread;
    const releaseThread=async()=>{
      if(continuation && run.sessionId){
        await ctx.workspaceRegistry.archiveSession(run.sessionId,{stopActivity:true});
        return;
      }
      if(!requestThread)return;
      bot.openParts=bot.openParts.filter(part=>part!==requestThread);
      await bots.save({required:true});
      await ctx.workspaceRegistry.archiveSession(requestThread.sessionId,{stopActivity:true});
    };
    try {
      if(continuation){
        // A fresh, unowned DS Bot Session cannot load or update any part of the
        // teacher's current native conversation, even after a service restart.
        sessionId=await bots.createSession('独立续答',{dir:bot.workDir});
        run.sessionId=sessionId;
        continuationSessions.add(sessionId);
        await store.updateRun(runId,{continuationSessionId:sessionId});
        agent=await bots.resolveAgent(sessionId);
      }else if(delegation){
        sessionId=await bots.createSession(teacher.name+' · 转交事项',{dir:bot.workDir});
        run.sessionId=sessionId;
        requestThread={sessionId,segments:[],startedAt:Date.now(),mindalongDelegation:true};
        (bot.openParts??=[]).push(requestThread);
        await bots.save({required:true});
        await bots.applyPermission(bot,sessionId);
        agent=await bots.resolveAgent(sessionId);
      }
      agent.model.select(route);
      ctx.permissionPresets?.set(agent.session,delegation||continuation?'read-only':accessMode);
    } catch(error) {
      try {await releaseThread();} finally {activeByBot.delete(bot.id);done();}
      throw error;
    }
    active.set(sessionId,run);
    const ownsRun=id=>runForSession(id)===run;
    const lifts=[];
    const cardCalls=new Set();
    const dismissCards=()=>dismissNativeCards(bots,bot.id,cardCalls).catch(error=>{
      ctx.logger.warn('Mentory 无法保存课堂卡片的关闭状态：%s',safeError(error));
    });
    let returned=false;
    const nativeTurns=new Map();
    const submissionId=runId??randomUUID();
    let submittedExchangeId, latestOwnedTurn, submissionFailure;
    let turnOrder=0;
    run.ownsNativeTurn=id=>nativeTurns.get(id)?.ownsInput===true;
    const isSubmittedInput=({source})=>source?.mentoryRunId===submissionId ||
      Boolean(submittedExchangeId && source?.kind===SOURCE_KIND &&
      source.exchangeId===submittedExchangeId && (source.audience==='user'||source.role==='secret'));
    const offEvent=ctx.on('session/event',(session,event)=>{
      if(!ownsRun(session.id)) return;
      const id=session.id;
      const turn=nativeTurns.get(id);
      if(event.type==='turn/start'){
        nativeTurns.set(id,{number:event.data.turn,order:++turnOrder,calls:new Map(),liveResults:new Map()});
        return;
      }
      if(event.type==='user/message' && turn && !turn.ownsInput){
        const {source}=event.data;
        // A handoff is owned only if the native switch from our prior turn
        // produced it. Forwarded inputs retain the submission's own identity.
        const resumed=latestOwnedTurn?.resumeId && source?.kind===SOURCE_KIND &&
          source.mentoryResume===latestOwnedTurn.resumeId;
        if(!signal?.aborted && (resumed || !latestOwnedTurn && isSubmittedInput(event.data))){
          turn.ownsInput=true;
          if(!latestOwnedTurn || latestOwnedTurn.order<turn.order)latestOwnedTurn=turn;
        }
      }
      if(event.type==='turn/end' && turn?.number===event.data.turn){
        nativeTurns.delete(id);
        const reason=turn.reason=event.data.reason;
        if(turn.ownsInput && ['blocked','error','aborted'].includes(reason?.kind) &&
          reason.reason?.kind!=='user' && !signal?.aborted){
          const job=bots.switchJobFor(id);
          if(job?.mentoryOriginTurn===turn.number)turn.resumeId=job.mentoryResume;
        }
      }
      if(event.type==='llm/retry-started' && turn?.ownsInput && turn.number===event.data.turn){
        run.syncPreview();
        onEvent({type:'status',status:'request_retry',sessionId:session.id,step:event.data.step});
      }
      if(continuityReceipts)continuityReceipts.observe(session,event);
      if(event.type==='assistant/message' && turn?.ownsInput && turn.number===event.data.turn) {
        const {message,turn,step}=event.data;
        const content=message?.content??[];
        for(const block of content){
          if(block.type==='tool-call' && ['ask_user','show_view'].includes(block.name))cardCalls.add(block.id);
        }
        const toolStep=content.some(block=>block.type==='tool-call');
        const text=visibleAssistantText(content.filter(block=>block.type==='text').map(block=>block.text).join('\n'));
        const handoff=text.trim()===HANDOFF_ACK;
        if(text.trim() && !handoff)run.texts.push(text);
        if(toolStep || text)run.syncPreview();
        onEvent({type:'status',status:'assistant_step',sessionId:session.id,messageId:message?.id,turn,step,
          kind:toolStep?'tool':handoff?'handoff':'reply'});
      }
      if(!turn?.ownsInput || turn.number!==event.data?.turn)return;
      if(event.type==='tool/call'){
        const {name,callId}=event.data;
        // Use the same visible-call boundary as DS Bot's steps. The existing
        // student labels also keep implementation-specific names out of receipts.
        if(!toolActivityTitle(name) || blockedTool(name) ||
          ['ask_user','request_secret','group_relay','show_view'].includes(name))return;
        const receipt={type:'tool',name,callId:createHash('sha256').update(JSON.stringify([id,turn.number,callId,event.seq])).digest('hex')};
        turn.calls.set(event.seq,{receipt,nativeCallId:callId,step:event.data.step});
        onEvent({...receipt,status:'started'});
      }
      if(event.type==='tool/result'){
        const call=turn.calls.get(event.sourceEventSeqs?.[0]);
        if(!call || call.nativeCallId!==event.data.message?.toolCallId || call.step!==event.data.step)return;
        turn.calls.delete(event.sourceEventSeqs[0]);
        const live=turn.liveResults.get(call.nativeCallId);
        turn.liveResults.delete(call.nativeCallId);
        const {name}=call.receipt;
        const outcome=live?.name===name?live.outcome:toolOutcome(name,{
          isError:typeof event.data.message.ok==='boolean'?!event.data.message.ok:undefined,
        });
        const {status,exitCode}=outcome;
        onEvent({...call.receipt,status,...(Number.isSafeInteger(exitCode)&&{exitCode})});
      }
    });
    const offTool=ctx.on('tools/result',(exec,result)=>{
      if(!ownsRun(exec.agent?.id) || blockedTool(exec.name))return;
      const turn=nativeTurns.get(exec.agent.id);
      if(!turn?.ownsInput)return;
      if(!exec.parent && toolActivityTitle(exec.name))
        turn.liveResults.set(exec.callId,{name:exec.name,outcome:toolOutcome(exec.name,result)});
      if(!delegation && result.isError===false){
        const question=exec.name==='ask_user' && questionFromCall(bots,exec);
        const view=exec.name==='show_view' && viewFromCall(bots,exec);
        const secret=exec.name==='request_secret' && nativeSecrets.fromCall(exec);
        if(question)run.question=question;
        if(view)run.views.push(view);
        if(secret)run.secretRequests.push(secret);
      }
    });
    const offError=ctx.on('agent/error',({agent:who,turn:number,error})=>{
      if(!ownsRun(who.id))return;
      const turn=nativeTurns.get(who.id);
      if(turn?.ownsInput && turn.number===number)turn.failure=error;
      // Before DSH can log the input, only the original agent's queued
      // submission establishes that a failure belongs to this run.
      else if(!latestOwnedTurn && who===agent &&
        [...who.inbox.nextTurn,...who.inbox.nextStep].some(message=>isSubmittedInput(message)))submissionFailure=error;
    });
    // The native switch entry clears before failed moves requeue their input.
    const switching=()=>bots.partReturningFor(bot.id)||[...bots.switchJobs()].some(job=>job.botId===bot.id);
    const cancel=()=>{for(const live of ctx.agents.list())if(ownsRun(live.id))live.cancel({kind:'user'});};
    signal?.addEventListener('abort',cancel,{once:true});
    try {
      const current = messages.at(-1) ?? {};
      let identityText = bot.instructions.split('\n', 1)[0];

      let courseLayer;
      let planningCourseId;
      if (!continuation) {
        const selectedCourses = new Set((current.contextReferences || []).filter(ref=>ref.type!=='learning-record').map(ref => ref.courseId));
        planningCourseId = !delegation && teacher.id === 'advisor'
          ? (selectedCourses.size === 1 ? [...selectedCourses][0] : selectedCourses.size ? undefined : current.courseReference?.id)
          : undefined;
        const layerCourseId = delegation?.kind === 'advisor-request'
          ? (delegation.purpose === 'course_agreement' ? delegation.courseId : undefined)
          : course?.id ?? planningCourseId;
        courseLayer = layerCourseId === course?.id ? course : layerCourseId ? store.getCourse(layerCourseId) : null;

        let workspaceReady = true;
        try {
          const workspace = await store.ensureTeacherWorkspace?.(teacher.id);
          if (workspace) onEvent({type:'status',status:'workspace_checked',...workspace});
        } catch (error) {
          workspaceReady = false;
          ctx.logger.warn('Mentory 无法补齐老师工作区：%s',safeError(error));
        }
        teacher = store.getTeacher?.(teacher.id) ?? teacher;
        const dataDir = store.dataDir ?? config.dataDir ?? 'runtime-data';
        const instructionDir = teacher.instructionDir ?? (!course ? bot.workDir : undefined);
        const identity = workspaceReady && instructionDir ? await readInstructionFile(dataDir,join(instructionDir,'identity.md')) : '';
        identityText = identity.trim() || identityText;
        const nativeProfile=bot.instructions?.split('\n') ?? [];
        if(nativeProfile[1]==='[mindalong-teacher-id:'+teacher.id+']')nativeProfile.splice(0,2);
        const nativeInstructions=nativeProfile.join('\n').trim();
        if(nativeInstructions && !delegation)identityText+='\n\n'+nativeInstructions;
        const discovery={dataDir,courseDir:courseLayer?.workDir,
          instructionDir:workspaceReady ? instructionDir : undefined,advisor:teacher.id==='advisor'};
        run.searchScope={dataDir,courseDir:course?.workDir};
        run.instructionScope=workspaceInstructionScope(discovery);
        if(workspaceReady && !handoff)run.mountSkills=target=>registerWorkspaceSkills(target,FileSystemSkillProvider,
          {...discovery,courseDir:course?.workDir,bundled:!delegation && !!instructionDir});
        run.reportInstructions=source=>onEvent({type:'status',status:'instructions_loaded',source:source?.kind,
          files:[...(identity ? [relative(dataDir,join(instructionDir,'identity.md'))] : []),
            ...(source?.changes??[]).map(change=>run.instructionScope.reportedFiles.get(change.path)).filter(Boolean)],
          instructionDir:instructionDir && relative(dataDir,instructionDir),layout:courseLayer?.layout});
      } else {
        const currentTeacher = store.getTeacher?.(teacher.id) ?? teacher;
        if (currentTeacher.instructionDir) {
          const text = await readInstructionFile(store.dataDir??config.dataDir,join(currentTeacher.instructionDir,'identity.md'));
          if (text.trim()) identityText = text.trim();
        }
      }
      const sentViewports=new Set(submission?.imageUrl && (submission.imagePath || verifiedImages?.some(image=>image.source==='viewport')) ? [submission.imageUrl] : []);
      const openCourseWorkspace=async (target,file,messageId)=>{
        if(accessMode==='read-only')throw Error('当前本机文件权限为只读。');
        const workspace=await realpath(store.dataDir);
        const workDir=resolve(workspace,relative(store.dataDir,target.workDir));
        if(!inDirectory(workspace,workDir) || await realpath(workDir)!==workDir)
          throw Error('无法核对目标课程的工作目录。');
        const {problem}=await verifyEvidenceFile(store.dataDir,file.path,file.sha256);
        if(problem)throw Error('原消息附件：'+problem+'。');
        if(run.fileScope && (run.fileScope.courseId!==target.id || run.fileScope.file.id!==file.id))
          throw Error('本轮已交接另一件附件或另一门课。');
        const directory=join(workDir,courseMaterialsDirectory);
        run.fileScope ??= {workDir,directory,courseId:target.id,file};
        return {courseId:target.id,workDir:directory,messageId,
          attachment:{id:file.id,name:file.name,path:file.path,sha256:file.sha256},
          instruction:'处理这件附件时，bash 用返回的绝对 workDir，解包或复制到该目录。其他文件工具填该目录下的绝对路径。附件路径仅供读取。'};
      };
      run.mount = target=>{
        if(signal?.aborted){target.cancel({kind:'user'});return;}
        if(run.scoped.has(target.id))return;run.scoped.add(target.id);
        if(run.mountSkills)lifts.push(run.mountSkills(target));
        // Scope-shadow DS Bot's general team/desktop prompt with the product's
        // actual learning role; keep its memory and continuity services intact.
        if(!continuation)lifts.push(
          target.ctx.systemPrompt.section({name:'bot-identity',order:640,interpolate:false,text:identityText}),
          target.ctx.systemPrompt.section({name:'teaching-rules',order:641,interpolate:false,text:teachingRules(course ? 'tutor' : 'advisor')}),
        );
        if(!continuation && !handoff && delegation?.kind!=='advisor-request')lifts.push(mountLessonHelper({agent:target,store,teacher,runId,signal,subagents:ctx.subagents,route}));
        if(run.writeWidget)lifts.push(...mountOpenMaicBoard(ctx,target,run.writeWidget));
        for(const tool of tools) {
        lifts.push(target.ctx.tools.register({name:tool.name,description:tool.description,parameters:tool.parameters,output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},async execute(args,exec){
          aborted(signal);aborted(exec.signal);
          const rejected=run.rejectedToolInputs?.get(exec.agent?.id);
          if(rejected?.get(exec.callId)===tool.name){
            rejected.delete(exec.callId);
            throw Error('这次工具参数里的数学反斜杠可能被当成换行或其他转义，本次调用没有执行。可用纯文本数学填写参数；同批已成功的操作保留。');
          }
          const result=await tool.execute(args,{teacherId:teacher.id,runId,session:exec.agent?.session,signal:exec.signal,callId:exec.callId,openCourseWorkspace,deliverPageImage:pageImageDelivery(supportsImages,exec)});
          if(tool.name==='board_read' && result.focusMarkId && supportsImages && result[markImageBytes]){
            const data=result[markImageBytes];
            if(data.length>ctx.attachments.imageLimits.maxImageBytes)return json({...result,regionImage:'unavailable'});
            const attachment=await ctx.attachments.saveImage({data,mediaType:'image/png',name:'原提交的标记局部.png'});
            aborted(signal);aborted(exec.signal);
            exec.deferContext(createUserMessage({source:{kind:'mindalong-board-history'},content:[
              {type:'text',text:'按原提交的题页内容和笔迹重绘的局部。消息 '+result.messageId+'，题页 '+result.pageId+'，标记 '+result.focusMarkId+'。学生发送时屏幕可能只显示了别处。'},
              {type:'image',attachment},
            ]}));
          }else if(!continuation && tool.name==='board_read' && !args.focusMarkId && args.messageId && supportsImages && result.source==='submission' && result.imageUrl
            && (!args.pageId || args.pageId===result.submittedPageId) && !sentViewports.has(result.imageUrl)) {
            sentViewports.add(result.imageUrl);
            const data=await savedViewportPng(store,teacher.id,result.imageUrl,result[historicalViewportHash],ctx.attachments.imageLimits.maxImageBytes);
            const attachment=data && await ctx.attachments.saveImage({data,mediaType:'image/png',name:'历史板书 · 发送时的画面.png'}).catch(()=>null);
            aborted(signal);aborted(exec.signal);
            if (!attachment) return json({...result,viewportImage:'unavailable'});
            // DSH accepts native images in this post-tool context, with a
            // distinct source so recalling a submission cannot create a student turn.
            exec.deferContext(createUserMessage({source:{kind:'mindalong-board-history'},content:[
              {type:'text',text:'这是原消息 '+args.messageId+' 发送时可见的黑板区域。'+(result.submittedPageId?'当时显示页 ID 为 '+result.submittedPageId+'。':'')+(result.snapshotWidgetMismatches?.length?'部分教具重绘与提交读数无法核对或不一致，请以学生实际提交的控件和读数为准。':'')},
              {type:'image',attachment},
            ]}));
          }
          return typeof result==='string'?result:json(result);
        }}));
        }
      };
      run.mount(agent);
      const privateClassroom=course && !delegation && teacher.role!=='group';
      const previousBoard=!continuation && privateClassroom && messages.findLast(m=>m.role==='user' &&
        m.id!==current.id && m.submission?.board)?.submission.board;
      const frozen=privateClassroom && submission?.board
        ? teachingBoardEvidence(submission.board,submission.pageId,previousBoard) : undefined;
      const citedSteps=privateClassroom && current.role==='user'
        ? storedBoardReferences(current).map(reference=>boardReferenceEvidence(submission?.board,reference,current.id)) : [];
      if(continuation){
        run.context=()=>[
          identityText,
          teachingRules(course ? 'tutor' : 'advisor'),
          '你正在独立续答一条原问题。仅依据学生的原提交解释问题，根据需要验算。黑板、学习记录、归档及后续课堂保持原状。中文回答。先回答学生卡住的那一步，保留理解所需的理由和条件。遇到原提交不足时，请说明缺少的条件。',
          frozen && '原提交时的冻结板书摘要：'+json({submittedPageId:submission.pageId,...frozen}),
          frozen && '可以用 board_read 查看这一次原提交的页目录、标记和块原文。',
        ].filter(Boolean).join('\n\n');
      }else{
        const sentAt = current.createdAt ? new Date(current.createdAt) : null;
        const liveCourse = () => courseLayer && (store.getCourse?.(courseLayer.id) ?? courseLayer);
        const directIds=new Set((current.attachments??[]).filter(file=>file.directUpload).map(file=>file.id));
        const modelCourse = () => {
          const facts=liveCourse();
          return courseContext(facts && store.getTeachingProgress
            ? {...facts,progress:store.getTeachingProgress(facts.id,teacher.id)} : facts,directIds);
        };
        if(current.role==='user'&&!delegation&&current.contextReferences?.some(ref=>ref.type==='learning-record'))
          run.sharedLearning=()=>({messageId:current.id,records:selectedLearningRecords(store,teacher,current.contextReferences)});
        const roleContext = () => [
          (() => {
            const current = store.getTeacher?.(teacher.id) ?? teacher;
            const guidance = current.teachingGuidance;
            const superseded = guidance && current.guidanceAgreementVersion!==undefined && current.preferencesVersion!==undefined &&
              current.guidanceAgreementVersion < current.preferencesVersion;
            return guidance && (superseded
              ? '这位老师的授课指引（学生确认的长期偏好；此指引基于较早的全局约定，冲突以当前约定为准）：\n'
              : '这位老师的授课指引（学生确认的长期偏好，按当前问题灵活采用）：\n')+guidance;
          })(),
          courseLayer && store.getHandoff && (() => {
            const handoff=store.getHandoff(courseLayer.id,{compact:true,includeAgreements:false});
            const shown=handoff.slice(0,3200);
            return '班主任给本课的最新交接：'+shown+(shown.length<handoff.length
              ? '\n可用 learning_history 的 handoffOffset='+shown.length+' 与 courseId='+courseLayer.id+' 续读。' : '');
          })(),
          courseLayer && learningRecordsContext(store.getTeachingRecords?.(courseLayer.id,teacher.id)??[]),
        ];
        const boardEvidence=()=>{
          if(!privateClassroom)return '';
          const live=store.getBoard?.(teacher.id)??board;
          const same=frozen && live?.version!=null && live.version===frozen.version && live.currentPageId===frozen.page?.id;
          return [
            '学生问黑板时先对照发言时已固定的纸面。截图只覆盖发送时的窗口，纸面其余位置由结构记录和 board_read 读取。position 是纸面上的块或页的位置，原书段号与题号应依原文。已有块的作者未知；学生圈一行只能说明指向了它。锚点是几何命中，ambiguous 表示落在多处，unlocated 表示只能核对位置。observedAt 和 drawnTargets 可区分落笔与发送时的位置。',
            frozen && '本条消息发送时的整板摘要：'+json({messageId:current.id,submittedPageId:submission.pageId,viewport:submission.viewport,captureScale:submission.captureScale,...frozen}),
            submission?.snapshotWidgetMismatches?.length && '发送时的 PNG 是重建画面。以下教具在重建时读数不同或未能核对，学生操作取提交记录的 observation：'+json(submission.snapshotWidgetMismatches),
            live && !same && '当前板书里的教具状态来自最近一次保存，要回答这次操作前后的变化请对照上方的提交记录。',
            live && (same?'当前黑板仍是该次提交的版本。':'已发布的黑板摘要：'+json(teachingBoardEvidence(live))),
            '正在讲解某张教具的实际状态时，可用 board_read 的 view="state" 与对应的 blockId 读取单卡回执。问这次操作默认读发送时的冻结提交。先说「按你发消息时的卡片」并报出所问的量名和读数，再解释原因。若明确读取 source="live"，说「我刚读到的已保存板书」，回执时刻是读取保存版本的时间。只有实际发起工具调用时才说刚查过。仅需概念或原理时直接解释。',
            'observation.readouts 是界面显示的读数，previous 是已记录的上一次操作。unconfirmed、unavailable 或缺少读数时，区分题设推得的结果和学生实际看见的读数。以学生本次请求决定如何呈现解答。摘要仅选取部分内容，需要时用 board_read({source:"submission",view:"pages"}) 查看全板目录，指定 pageId 和 view:"marks" 或 "blocks" 定位原文，按 nextOffset 续读。当前板用 source:"live"，过去的提交按 messageId 回读。'
          ].filter(Boolean).join('\n');
        };
        const planContext=()=>{
          const plan=store.getModelPlan?.() ?? store.getPlan?.();
          if(plan)tools.find(tool=>tool.name==='update_plan')?.observePlan?.(plan);
          return '全科最新学习安排：'+json(plan);
        };
        run.context=delegation ? ()=>[
          handoff ? '学生请你接手一道卡住的问题。根据所选原答和冻结的原板书，指出原答里卡住的具体一步。板书记录了之前的讲法。除非学生在卡点说明里要求沿用它，请找一个不同、等价且学生当下可以尝试的起步动作，不要顺着板上原来的推导继续算。题目限制做法时，可以换一种表示或检验方式。直接向学生答复，留一步给学生试。'
          : delegation.kind==='advisor-request'
            ? '学生委托课程老师转交这项请求。按原话及明确范围办理对应的约定或计划，核对结果并向原课堂回报。'
            : '本次为班主任委派。使用本课的公开记录、约定和资料回答具体问题。需要学生决定时把取舍交给班主任说明。委派原文不代表学生亲口作答或同意长期约定。',
          ...roleContext(),
          courseLayer && json(modelCourse()),
          !course && Number.isFinite(sentAt?.valueOf()) && '本条消息发送时的本机日期：'+sentAt.toLocaleDateString('zh-CN',{dateStyle:'full'}),
        ].filter(Boolean).join('\n\n') : ()=>[
          '商量时先说建议或需要学生决定的事。办妥后先说实际保存的结果。简单问题直接回答，按学生请求给足必要细节。',
          '默认先用两到四句口语回答眼下这一问，讲一个关键判断或下一步。刚写过板书或清单时，只指向学生该看的位置，无需把内容再讲一遍。学生要求完整推导、复盘或成稿时按要求展开。',
          privateClassroom && '黑板每页聚焦一件事。留核心公式、四到六行主干、必要的图和学生圈画。引用现成题目时只写题号和推导所需的条件。为什么这么走、反例和逐步提示留在短对话里，保留变量定义和推导的严谨性。',
          run.deliverFile && ((courseOnly
            ? '本机文件权限为「仅课程目录可读写」。文件工具和命令的工作目录是 '+run.workDir+'。课程外路径在命令中不可见，访问时报找不到文件或拒绝写入。请使用本目录内的实际文件。'
            : '本机工具以 '+run.workDir+' 为工作起点，按当前权限访问学生指定的路径。')+
            '学生要处理作业文件或拿到文件时，直接用 read 读取指定文件、用 write 或 edit 保存实际脚本，再用命令工具执行并检查退出结果。交付前按学生要求核对成品及实际路径。多份成品优先在同一轮调用原生 present，把每个成品的路径各填入 files 的一项，超过工具上限则分批调用。单份成品或 present 不可用时用 deliver_file 逐份交付。核对成功回执是否覆盖每份成品，再报告交付结果。只有成功交付的成品才会在聊天和资料页获得可打开的链接。普通文件任务按当前请求直接处理。'),
          localFileInstructions,
          run.privateTools.has('course_workspace') &&
            '学生明确要求把原附件归到某门课时，沿用学生已选课程的编号，未选时用 course_directory 核对。逐件用 route_material 移动原件，原消息仍能打开同一份文件。需要解包、转换或制作新文件时，用 course_workspace 交接原件，在课内处理并按实际路径登记成果。仅上传、引用课程或询问建议时保持原件和课程资料原状。',
          course && '把按学生要求供本课阅读的文件保存在课内 '+courseMaterialsDirectory+'/。普通写入完成后资料页会更新。原消息的原件仍从原消息打开。',
          run.writeWidget && '黑板支持 openmaic-widget 和本地 widget_capabilities。教具可以用稳定的页、块、控件标识修订。隔离预览会记录实际操作与可见反馈。',
          '学生当前的明确要求决定这次怎么做。结合本老师授课指引、本课约定、全局约定以及已有对话选择合适的帮助方式。',
          '从压缩检查点或交接接题时，按原题页和学生最后确认的一步继续。需要核对原句时用 read_own_chat。当前安排和约定以本轮读到的工作区为准；交接中的临时选择只适用于原场景。',
          ...roleContext(),
          run.privateTools.has('board_read') && '需要核对冻结板书时用 board_read。',
          boardEvidence(),
          !course && Number.isFinite(sentAt?.valueOf()) && '本条消息发送时的本机日期：'+sentAt.toLocaleDateString('zh-CN',{dateStyle:'full'})+'。解读“明天”“下周三”时以发言当日和学生说明为准。',
          !course && !planningCourseId && store.getCourseProgressSummaries && '在学课程进度。用 course_directory 按名字查找在学及归档课程，用 course_progress 查看指定课程全文：'+json(store.getCourseProgressSummaries()),
          !course && !planningCourseId && planContext(),
          course?.id && store.getRecentClassroomExchanges && '本课堂原话，可用 learning_history(exchanges=true) 按 nextBeforeMessageId 续查：'+json(classroomExchangePage(store.getRecentClassroomExchanges(course.id,teacher.id),{chars:3200,prompt:true})),
          '课程元数据：'+json(modelCourse()),
          '以学生本次消息为准。圈画本身不发起对话。老师的备课计划、旧练习和交接中的建议不能成为本轮帮助边界。判断每一步是否使用了学生本次改变后的条件。已知部分直接讲，有必要时只问会改变判断的条件。',
          '需要材料出处时先检索或读取对应材料，引用实际看到的原文和物理页码。保留未被要求移除的学生原答、笔迹和教具状态。',
          run.privateTools.has('propose_video_classroom') && '学生需要视频时，从当前私聊调用 propose_video_classroom，说明目标、资料出处及按教案决定的场景顺序。提交计划后，请学生点击确认。',
          privateClassroom && !supportsImages && '本次无法读图，先用标记锚点、所在块原文和结构化读数核对；仍有会影响解释的歧义时，请学生确认具体一行。',
        ].filter(Boolean).join('\n\n');
      }

      const savedRun=!delegation && store.getRun?.(runId);
      const cardAnswer=!continuation && savedRun && (savedRun.cardAnswer??savedRun.questionAnswer);
      const content=[{type:'text',text:cardAnswer?.text || messageText(current) || '请查看我提交的黑板和附件，继续辅导。'}];
      for(const [index,step] of citedSteps.entries()){
        const {source,...location}=step;
        const focus=step.passage ? '学生的问题指向 passage.quote 中选中的原文。before 和 after 供核对上下文。'
          : step.formula ? '学生的问题指向 formula 中选中的公式。' : '学生的问题指向这次提交中的原文。';
        const numbered=citedSteps.length>1?'第 '+(index+1)+' 处。':'';
        content.push({type:'text',text:'学生明确引用的原板书步骤。'+numbered+focus+'\n'+json(location)+(step.passage?'':'\n块原文\n'+source)});
      }
      if(!continuation && !delegation && current.role==='user'){
        const notes=forwardedNotesBefore(messages,current.id);
        if(notes)content.push({type:'text',text:notes});
      }
      if(!continuation && current.courseReference)content.push({type:'text',text:'学生选中的课程空间：'+json(current.courseReference)});
      if(!continuation && current.contextReferences?.length){
        const refs=selectionContext(store,current.contextReferences);
        if(refs.length)content.push({type:'text',text:'学生明确引用的课程、老师或群聊（编号用于定向工具，引用本身只提供上下文）：'+json(refs)});
      }
      if(!continuation && teacher.id==='advisor' && current.planReference) {
        content.push({type:'text',text:'学生从学习安排清单选中的一条安排：'+json(current.planReference)+'。若学生要调整它，按 ID 读取并更新同一条。'});
      }
      const images=verifiedImages??[];
      if(!verifiedImages && supportsImages && submission?.imagePath){
        // The viewport is only supporting evidence for the current page.
        // Marks on a different page are available in the structured submission.
        const {bytes,problem}=await readEvidenceBytes(store.dataDir,
          evidencePath(store.dataDir,submission.imageUrl,submission.imagePath),submission.imageSha256);
        if(problem)throw Error('原板书截图：'+problem+'。请返回原问题查看仍可用的证据。');
        images.push({data:bytes,mime:'image/png',name:'发送时的黑板.png',source:'viewport'});
      }
      for(const ref of current.references || []) {
        content.push({type:'text',text:referencePrompt(ref,supportsImages,{frozenOnly:!!continuation})});
        if(!verifiedImages && ref.imagePath && supportsImages)images.push({path:ref.imagePath,mime:ref.imageMime,name:ref.name+(ref.page?' · 第 '+ref.page+' 页':'')});
      }
      for(const file of current.attachments??[]) {
        if(verifiedImages && fileImageMime(file))continue;
        if(file.mime?.startsWith('image/')&&file.path)images.push(file);
        else {
          const filename=materialEvidencePath(store.dataDir,file);
          const text=continuation ? await frozenAttachmentText(store.dataDir,file) : !file.directUpload ? file.text : undefined;
          if(text)content.push({type:'text',text:`附件 ${file.name??file.id}（${file.id??''}）\n${clip(text,18000)}`});
          else content.push({type:'text',text:'\n'+directAttachmentPrompt({...file,path:filename})+'\n'});
        }
      }
      if(images.length && !supportsImages)throw new Error('这次提问附有图片。请在模型连接中选择支持图片的模型后重试。');
      for(const image of images) {
        aborted(signal);
        const data=image.data??await readFile(image.path);
        const attachment=await ctx.attachments.saveImage({data,mediaType:image.mime??'image/png',name:image.name});
        content.push({type:'image',attachment});
      }
      onEvent({type:'status',status:'running',sessionId,botId:bot.id,nativeImages:images.length});
      const requestId=current.id??runId??randomUUID();
      aborted(signal);
      let exchangeId;
      if(handoff){
        exchangeId=submittedExchangeId=delegation.requestId;
        run.authorizedHandoff={exchangeId,evidence:authorizedHandoff};
        const request=bots.requestIdentity({caller:sender.bot.id,context:'chat',name:exchangeId,payload:{to:bot.id,exchangeId}});
        const deliver=(retried=false)=>{
          aborted(signal);
          return bots.deliver({fromId:sender.bot.id,toId:bot.id,sessionId,role:'request',audience:'user',exchangeId,
            retried,text:'学生确认的同课接手请求 '+exchangeId});
        };
        const admission=await bots.admitRequest(request,deliver);
        // A native retry reuses the exchange and does not append a second ledger entry.
        if(delegation.retry && ['replay','expired','uncertain'].includes(admission.status))await deliver(true);
        else if(admission.status!=='sent')throw Error('接手请求已有原生回执，请查看原对话。');
        onEvent({type:'status',status:'delegated',fromTeacherId:delegation.fromTeacherId,toTeacherId:teacher.id,exchangeId,fromBotId:sender.bot.id,toBotId:bot.id,sessionId});
      }else if(delegation){
        exchangeId=submittedExchangeId=delegation.requestId??runId??requestId;
        await bots.deliver({fromId:sender.bot.id,toId:bot.id,sessionId,text:content.filter(block=>block.type==='text').map(block=>block.text).join('\n\n'),role:'request',audience:'user',exchangeId,images:content.filter(block=>block.type==='image').map(block=>block.attachment)});
        onEvent({type:'status',status:'delegated',fromTeacherId:delegation.fromTeacherId,toTeacherId:teacher.id,exchangeId,fromBotId:sender.bot.id,toBotId:bot.id,sessionId});
      }else if(continuation){
        const input=createUserMessage({content,source:{kind:'user',rpcId:requestId,mentoryRunId:submissionId}});
        agent.followup(input);
      }else if(savedRun?.secretNote){
        submittedExchangeId=requestId;
        await bots.deliver({toId:bot.id, sessionId, role:'secret', text:savedRun.secretNote, exchangeId:requestId});
      }else{
        // The native client prepares capabilities before sending to an existing
        // agent. Mentory sends directly, so give the same mounts time to settle.
        await bots.ensureCapabilities(sessionId);
        aborted(signal);
        const source={...(current.source?.kind===scheduledOrigin ? {kind:'schedule'} : cardAnswer?.source || {kind:'user'}),rpcId:requestId,mentoryRunId:submissionId};
        const input=createUserMessage({content,source});
        agent.followup(input);
      }
      if(signal?.aborted)cancel();
      await agent.whenIdle();
      // Wait for the check itself as well as its possible switch job. The
      // check first reads model and history state before any job is visible.
      let finalAgent=agent;
      while(!continuation){
        await defer();
        await bots.contextCheckFor(finalAgent.id);
        await Promise.all([...(run.auxiliary??[])]);
        while(switching()){aborted(signal);await new Promise(r=>setTimeout(r,40));}
        finalAgent=await bots.resolveAgent(threadCurrentOfPart(bot,sessionId));
        await finalAgent.whenIdle();
        await defer();
        if(!bots.contextCheckFor(finalAgent.id) && !(run.auxiliary?.size) &&
           !switching() && finalAgent.status==='idle')break;
      }
      await ctx.sessions.flush(finalAgent.session);
      if(continuityReceipts){
        const question=messages.findLast(directStudentMessage);
        const boardPageId=submission?.pageId;
        const materialPages=question?.references?.flatMap(ref=>ref.page?[{id:ref.materialId??ref.fileId,page:ref.page}]:[]);
        const evidence={studentMessageId:question?.id,boardPageId,...(materialPages?.length?{materialPages}:{})};
        const receipts=await continuityReceipts.collect(finalAgent.session,sessionId,evidence).catch(error=>{
          ctx.logger.warn('Mentory 无法核对已保存的续学检查点：%s',safeError(error));
          return [];
        });
        receipts.forEach(onEvent);
      }
      if(!continuation)await store.updateTeacher(teacher.id,{runtimeBotId:bot.id,upstreamSessionId:bots.chatOf(bot.id)});
      aborted(signal);
      const terminal=latestOwnedTurn?.reason;
      if(terminal?.kind==='max-tokens')
        throw Error('模型回复达到输出上限，已保留收到的内容，可以重试。');
      const failure=terminal?.kind==='error'?terminal.error
        : !terminal ? (latestOwnedTurn?latestOwnedTurn.failure:submissionFailure) : undefined;
      if(failure)throw Object.assign(new Error(safeError(upstream.redact(failure.message??failure))),{code:failure.code});
      if(terminal && terminal.kind!=='completed')throw Error('模型调用已中断');
      const text=run.texts.join('\n\n');
      if(!text && !run.question && !run.views.length && !run.secretRequests.length)throw new Error('模型本轮没有返回可显示的回复，已保留原消息与板书，可以重试。');
      if(!terminal)throw Error('模型调用已中断');
      returned=true;
      return {text,dismissCards,question:run.question,views:run.views,secretRequests:run.secretRequests,usage:run.usage,
        ...(!continuation?{sessionId:bots.chatOf(bot.id),botId:bot.id}:{}),
        ...(delegation?{delegation:{fromTeacherId:delegation.fromTeacherId,toTeacherId:teacher.id,exchangeId,sessionId:finalAgent.id}}:{})};
    } finally {
      if(signal?.aborted) {
        cancel();
        while(switching()){cancel();await new Promise(r=>setTimeout(r,40));}
        cancel();
        await Promise.all(ctx.agents.list().filter(live=>ownsRun(live.id)).map(live=>live.whenIdle()));
      }
      signal?.removeEventListener('abort',cancel);
      offEvent();offTool();offError();
      if(!returned)await dismissCards();
      for(const lift of lifts.reverse())lift();
      active.delete(sessionId);
      try {await releaseThread();} finally {activeByBot.delete(bot.id);run.done();}
    }
  }
  function rollover(teacher,options={}) {
    if(closing)return Promise.reject(new Error('运行层正在关闭，请重新启动后继续。'));
    const task=doRollover(teacher,options).finally(()=>maintenance.delete(task));maintenance.add(task);return task;
  }
  async function doRollover(teacher,{summary='',modelSelection}={}) {
    if(closing)throw new Error('运行层正在关闭，请重新启动后继续。');
    const course=teacher.courseId?store.getCourse(teacher.courseId):undefined;
    const {bot,agent,sessionId}=await ensureTeacher(teacher,course);
    if(agent.status!=='idle'||activeByBot.has(bot.id)||manualRollovers.has(bot.id))throw new Error('请等待当前辅导结束或先取消，再整理会话。');
    const {route}=modelSelection===undefined
      ? lessonModel(teacherModelPreference(config,teacher,bot),{fallback:true}) : lessonModel(modelSelection);
    const signal=shutdown.signal;
    const cancel=()=>{
      const current=bots.chatOf(bot.id);
      for(const live of ctx.agents.list()){
        if(live.id===sessionId || live.id===current)live.cancel({kind:'user'},{keepInbox:true});
      }
    };
    manualRollovers.set(bot.id,{sessionId,route});
    signal.addEventListener('abort',cancel,{once:true});
    try {
      aborted(signal);
      await bots.newPart(sessionId);
      // newPart acknowledges scheduling. The native job owns its maintenance
      // signal until it settles, even if the caller stops during the handoff.
      const job=[...bots.switchJobs()].find(item=>item.botId===bot.id && !item.roomId && item.manual);
      while(job && [...bots.switchJobs()].includes(job)){
        if(signal.aborted)cancel();
        await new Promise(resolve=>setTimeout(resolve,40));
      }
      const next=bots.chatOf(bot.id);
      if(next===sessionId){aborted(signal);throw new Error('会话交接未能建立新段，原对话可继续。');}
      const fresh=await bots.resolveAgent(next);
      if(signal.aborted)cancel();
      await fresh.whenIdle();
      aborted(signal);
      if(job?.kept)throw new Error('会话交接仍有待恢复的内容，请从当前对话继续。');
      if(summary){fresh.inject(createUserMessage({content:[{type:'text',text:'本课程续学说明：'+summary}],source:{kind:'user',rpcId:'rollover-'+next}}));await ctx.sessions.flush(fresh.session);}
      await store.updateTeacher(teacher.id,{runtimeBotId:bot.id,upstreamSessionId:next});
      if(store.setSession)await store.setSession(teacher.id,{id:next,previousId:sessionId,summary});
      return {botId:bot.id,sessionId:next,previousSessionId:sessionId};
    } finally {
      signal.removeEventListener('abort',cancel);
      manualRollovers.delete(bot.id);
    }
  }
  const runGroup=courseGroupRuntime({bots,ctx,store,ensureTeacher,relay,roomModels,lessonModel,pageImageDelivery,handoffAck:HANDOFF_ACK});
  const schedules=config.enqueueScheduled && await mountScheduleDelivery({ctx,bots,store,
    schedulePlugin:()=>upstreamImport('@deepseek-ai/dsh-schedule'),enqueue:config.enqueueScheduled,ensureTeacher,ensureRoom:runGroup.ensureRoom,
  }).catch(async error=>{await upstream.close();throw error;});
  return {runTurn,runGroup,schedules,courseRoster:courseRoster({bots,ctx,store,ensureTeacher}),capabilities:capabilitySettings({bots,store,ensureTeacher}),groupWork:groupWork.read,rollover,settleSecret:nativeSecrets.settle,
    async setTeacherModel(teacher,selection) {
      const course=teacher.courseId?store.getCourse(teacher.courseId):undefined;
      const {bot}=await ensureTeacher(teacher,course);
      await saveTeacherModel(bots,config,teacher,bot,selection);
    },
    resumeClassroomRecovery:()=>bots.resumeClassroomRecovery?.(),
    pendingCards:async teacher=>{
      const cards=await nativeCardsFor(bots,teacher);
      return {
        pendingQuestion:cards?.question && store.hasPublishedCard(teacher.id,'question',cards.question.id) ? publicQuestion(cards.question) : undefined,
        pendingView:cards?.view && store.hasPublishedCard(teacher.id,'view',cards.view.id) ? publicView(cards.view) : undefined,
        secretRequests:await nativeSecrets.list(teacher),
      };
    },
    prepareQuestionAnswer:(teacher,input)=>prepareQuestionAnswer(bots,teacher,input,
      id=>store.hasPublishedCard(teacher.id,'question',id)),
    prepareViewAnswer:(teacher,input)=>prepareViewAnswer(bots,teacher,input,
      id=>store.hasPublishedCard(teacher.id,'view',id)),
    upstream:()=>({home:upstream.home,version:'0.2.2-rc.1',botsVersion:'0.3.8'}),close(){return closePromise??=(async()=>{closing=true;shutdown.abort(new Error('运行层正在关闭，本轮可重试。'));await Promise.allSettled([...ensuring.values(),...maintenance]);await Promise.all([...activeByBot.values()].map(run=>run.finished));removeStream();instructionPreStep();continuationPreStep();imageProjection();bridgeLift();contextLift();detachToolGuard();detachFileDispatch();if(detachCourseCommandReceipt)detachCourseCommandReceipt();await upstream.close();})();}};
}

function courseContext(course,excluded) {
  if(!course)return null;
  const files=(course.materials??course.files??[]).filter(file=>!excluded.has(file.id));
  const paths=new Map(directoryEntries({...course,materials:files}).map(item=>[item.id,item.folder]));
  return {id:course.id,name:course.name,teacherId:course.teacherId,progress:course.progress,workDir:course.workDir,materials:files.map(file=>({id:file.id,name:file.name,mime:file.mime,pages:file.pages,url:file.url,hasText:!!(file.textPath||file.text),sections:[paths.get(file.id)],sourcePages:file.sourcePages,extractionStatus:file.extractionStatus}))};
}
function botInstructions(teacher) {
  const name = (teacher.name || '学习老师').replace(/[\r\n]+/g, ' ');
  return name+'\n[mindalong-teacher-id:'+teacher.id+']';
}

async function readInstructionFile(dataDir,filename) {
  return readWorkspaceText(dataDir,filename).catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
}

function learningRecordsContext(records) {
  const rows = (Array.isArray(records) ? records : []).map((record, index) => ({
    record, index, time: Date.parse(record?.createdAt) || 0
  })).sort((a, b) => a.time - b.time || a.index - b.index);
  const latest = new Map();
  for (const row of rows) if (row.record?.teacherId) latest.set(row.record.teacherId, row);
  const projected = rows.map(({ record }) => {
    if (!record?.teacherId || latest.get(record.teacherId)?.record === record) return record;
    const { unresolved, nextStep, ...history } = record;
    return history;
  });
  return '本课学习记录（按时间从早到晚排列；每位老师最后一条是其当前判断，更早的条目只作过程历史，其中的「尚未解决」「下次继续」已被该老师后续记录取代，不再作为当前要求；全课最新起点以课程元数据里的 progress 为准。需要早期完整记录时调用 learning_history）：'
    + json(projected);
}

function teachingRules(role) {
  const course = role === 'tutor';
  return [
    '回答、查阅、给建议可以直接做。建课、写入安排、保存长期约定要先得到学生同意；学生已明确要求的范围可直接办理。存在会改变结果的真实取舍且已有依据不足时，说明差别，再简短询问。',
    '学生也可以请你处理本机文件、运行计算或制作文档。以本课目录为工作起点。用 grep 或 glob 查找本课存档时，指定 originals、extracted 或具体资料文件。用实际工具验证输出，把成果交付到聊天和资料库。只处理文件时，按用户要求交付文件及必要的说明。学习记录依据学生真实的作答、阅读和商定事项。',
    '以实际工具结果报告操作完成情况。失败的操作如实说明，合适时可按回执修正后再试。',
    '一次选择只对当下生效。学生实际表达的持久偏好、决定和订正可以用 remember 保存，来源与日期由系统自动记录。老师名册里的授课指引用于学生明确要编辑的既有指引。全课或全科的约定由班主任通过学习约定工具维护。由老师推断的做法、一个例题的表现和班主任建议均不构成学生的长期偏好。',
    course
      ? '依据原题与学生的实际请求选择讲解方式。board_problem 保存题面，board_solve 保存题面与作答，board_write 用于写入和修订块。'
      : '学生明确要求或同意之后，用 create_course 保存课程与交接，用 update_plan 保存安排。老师拟的安排先在聊天中用普通文字说明内容并询问是否保存。等学生同意再写入。学生拒绝或还在考虑时不写入。需要学科判断时用 consult_teacher，核对回执后再转述。',
    '数学公式包括短幂与下标都加行内或独立公式定界符。代码保留原始语法并使用带语言名的围栏。从题设和学生的卡点讲清原理与关键推导。推导须依据已知条件、定义或已经证明的结果，不可先假定待证的等量关系。关键结论应与原材料、适用条件和实际操作结果相符。把学生需要的步骤放在讲解或板书。有误就更正旧板书和记录。只报告实际读取、执行或验证过的结果。',
    '按学生本轮指定的范围和篇幅回答。学生要求保留黑板、学习记录或记忆时，不修改相应内容。只问教具现在显示什么时，读取他发送时冻结的教具状态，区分读到的量和推算。',
    '需要学生原话时用 read_own_chat。一次性的选择留在对话。',
    course
      ? '用 read_agreement 查本课约定。学生明确要求长期调整本课或全科约定时，用 forward_student_request 转达原话给班主任。课程反馈用 record_learning。'
      : '先用 read_agreement 读取原文，再用 write_global_agreement 或 write_course_agreement 保存学生确认的长期约定。全科待办用 update_plan。'
  ].filter(Boolean).join('\n');
}
