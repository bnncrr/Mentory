import {visibleAssistantText} from './tool-notation.mjs';
import {referencePrompt} from '../reader.mjs';
import { constants } from 'node:fs';
import { mkdir, open, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { directAttachmentPrompt, localFileInstructions, selectedLearningRecords, selectionContext } from '../conversation-context.mjs';
import { materialEvidencePath, verifyEvidenceFile } from '../submission-evidence.mjs';
import { isCredentialMaterialName, materialMimeTypes } from '../material-types.mjs';
import { directoryEntry, verifyUploadedDirectory } from '../directory-attachments.mjs';
import {mountLessonHelper} from './lesson-helper.mjs';
import {createGroupPolicy} from './ds-bot-host.mjs';
import {groupBinding,nativeCourseRoomName,nativeTeacherId} from './native-ownership.mjs';

const goalEventText = new Map(Object.entries({
  draft:'群目标商定中',start:'已开始群目标',revise:'已修改群目标',
  pass:'已完成群目标的一步',rework:'群目标的这一步还需调整',complete:'已完成群目标',
  pause:'已暂停群目标',resume:'已继续群目标',stop:'已停止群目标',
}));

function groupAbortError(signal) {
  return signal.reason ?? new DOMException('群聊已停止，已保留内容。','AbortError');
}
function raceGroupSignal(promise, signal) {
  if (signal.aborted) return Promise.reject(groupAbortError(signal));
  let listener;
  const aborted = new Promise((_, reject) => {
    listener = () => reject(groupAbortError(signal));
    signal.addEventListener('abort', listener, {once:true});
  });
  return Promise.race([promise, aborted]).finally(() => {
    if (listener) signal.removeEventListener('abort', listener);
  });
}

function unauthorizedGroupRequest(failure, provider, receivedBlocks) {
  if(failure?.status!==undefined)return failure.status===401;
  // The locked compatibility adapter can discard the numeric status. Its
  // SDKs prefix the HTTP error body when rejected before any content blocks.
  return !receivedBlocks && failure?.code==='AUTH' && provider!=='deepseek-official' &&
    (/^401:? \{/.test(failure.message) || failure.message?.startsWith(provider+' API error (401): {'));
}

// Unlike groupLinesAfter, the book includes silent passes and terminal round
// reports. The same opener can have several attempts, all within this slice.
function readOutcome(records,initial,members,stops){
  const state=new Map(initial.map(id=>[id,'waiting']));
  const errors=new Map(),byName=new Map(members.map(({bot})=>[bot.name,bot.id]));
  const missed=new Set();
  let stopIndex=0,opener,hasReply=false;
  for(const [index,line] of records.entries()){
    if(line.session&&!line.botId&&!line.kind&&line.seq){
      if(opener)throw Error('群里已有更新的消息，请从当前对话继续。');
      opener=line;
    }
    if(line.botId){
      if(!line.kind&&(line.text||line.files?.length)){state.set(line.botId,'replied');hasReply=true;}
      else if(line.kind==='done')state.set(line.botId,'replied');
      else if(['working','approval','stopped','cut'].includes(line.kind))state.set(line.botId,'waiting');
    }
    if(line.about&&['failed','missed','helper-failed'].includes(line.reason)){
      state.set(line.about,'waiting');errors.set(line.about,line.detail||'群成员未能完成回复。');
    }
    if(line.event==='round'){
      const beforeStop=line.stopped&&stops[stopIndex]?.at<=index?stops[stopIndex++]:null;
      for(const name of line.passed||[]){
        const id=byName.get(name);
        if(!id)continue;
        // DS Bot also puts cancelled and missed slots in passed. A stop
        // snapshot distinguishes a genuine earlier PASS from interrupted work.
        const interrupted=line.stopped&&!beforeStop?.passed.includes(id);
        if(interrupted||missed.has(id))state.set(id,'waiting');
        else if(!line.passedIds || line.passedIds.includes(id))state.set(id,'passed');
      }
      for(const id of line.passedIds??[])if(!missed.has(id))state.set(id,'passed');
      for(const id of line.deferredIds??[])state.set(id,'waiting');
      for(const id of beforeStop?.pending||[])state.set(id,'waiting');
      for(const name of line.failed||[]){
        const id=byName.get(name);if(id)state.set(id,'waiting');
      }
      missed.clear();
    }
    if(line.reason==='missed'&&line.about)missed.add(line.about);
  }
  const pending=[...state].filter(([,status])=>status==='waiting').map(([id])=>id);
  return {pending,opener,hasReply,error:pending.map(id=>errors.get(id)).find(Boolean)};
}

function contextPage(text,offset,chars) {
  const content=text.slice(offset,offset+chars);
  return {content,...(offset+content.length<text.length && {nextOffset:offset+content.length})};
}

// The native relay opens a room round without asking a model whom to route to.
// DS Bot owns its member sessions, transcript order, @ calls and [PASS] handling.
export function courseGroupRuntime({bots,ctx,store,ensureTeacher,relay,roomModels,lessonModel,pageImageDelivery,handoffAck}) {
  // A member's live turn clears before DS Bot finishes delivering its late
  // reply. Hold the run (and its tools) open until that delivery settles.
  const lateDeliveries = new Map();
  for (const method of ['lateRoomReply', 'lateRoomFailure']) {
    const deliverLate = bots[method].bind(bots);
    bots[method] = (sessionId, info, ...rest) => {
      const roomId = bots.groupOwners.get(sessionId)?.roomId ?? info?.roomId;
      const delivery = deliverLate(sessionId, info, ...rest);
      const deliveries = lateDeliveries.get(roomId);
      if (deliveries) {
        deliveries.add(delivery);
        const settled = () => deliveries.delete(delivery);
        delivery.then(settled, settled);
      }
      return delivery;
    };
  }
  const roomMounts=new Map();
  const deliver=bots.deliver.bind(bots);
  bots.deliver=async input=>{
    const mount=roomMounts.get(input.roomId);
    if(mount&&input.role==='room'&&input.sessionId)mount(await bots.resolveAgent(input.sessionId),input.files);
    return deliver(input);
  };
  const preparing = new Map();
  const draining = new Map();
  const ensureRoom = (group, course, signal) => {
    if(signal?.aborted)return Promise.reject(groupAbortError(signal));
    const current=preparing.get(group.id);
    if(current){
      const pending=current.binding?current.prepared:current.ownerWait.catch(error=>{
        if(current.binding)return current.prepared;
        if(current.abandoned)return ensureRoom(group,course,signal);
        throw error;
      });
      return signal?raceGroupSignal(pending,signal):pending;
    }
    const entry={binding:false,abandoned:false};
    const done = () => {
      if (preparing.get(group.id) === entry) preparing.delete(group.id);
      signal?.removeEventListener('abort', abandon);
    };
    const abandon=()=>{
      if(entry.binding)return;
      entry.abandoned=true;
      done();
    };
    preparing.set(group.id,entry);
    signal?.addEventListener('abort',abandon,{once:true});
    entry.prepared=Promise.resolve().then(()=>prepareRoom(group,course,signal,()=>{
      entry.binding=true;
      signal?.removeEventListener('abort',abandon);
    }));
    entry.prepared.then(done,done);
    entry.ownerWait=signal?raceGroupSignal(entry.prepared,signal):entry.prepared;
    return entry.ownerWait;
  };
  async function prepareRoom(group, course, signal, startBinding) {
    signal?.throwIfAborted();
    await bots.load();
    signal?.throwIfAborted();
    const invalidRoster=()=>Object.assign(Error('群里有未绑定到本课的成员，请从课程目录继续。'),{code:'GROUP_ROSTER_CHANGED'});
    let {room,conflict}=groupBinding(bots.state,group);
    if(conflict || room && !room.mentoryManaged)throw invalidRoster();
    const memberIdsInCourse=room?.members.map(id=>nativeTeacherId(bots.botOf(id))) ?? group.teacherIds;
    const members=[];
    for(const id of memberIdsInCourse){
      signal?.throwIfAborted();
      if(!id)throw invalidRoster();
      let teacher;
      try{teacher=store.getTeacher(id);}catch{throw invalidRoster();}
      if(teacher.courseId!==course.id || teacher.role!=='tutor')throw invalidRoster();
      members.push({teacher,bot:(await ensureTeacher(teacher,course)).bot});
    }
    signal?.throwIfAborted();
    // Once native persistence starts, keep the durable result available to retries.
    startBinding();
    const memberIds=members.map(m=>m.bot.id);
    if(!room)room=await bots.createRoom({name:nativeCourseRoomName(group),members:memberIds,admin:memberIds[0],mode:'admin',mentoryManaged:true});
    else if(memberIds.some((id,index)=>id!==room.members[index]))throw invalidRoster();
    if(group.runtimeRoomId!==room.id || JSON.stringify(group.teacherIds)!==JSON.stringify(memberIdsInCourse))
      await store.updateTeacher(group.id,{runtimeRoomId:room.id,teacherIds:memberIdsInCourse});
    return { room, members, memberIds };
  }
  async function runGroup({group,course,message,run,tools,signal,onReply,onInference,modelSelection,verifiedImages}){
    const {route,supportsImages}=lessonModel(modelSelection);
    const {room,members,memberIds}=await ensureRoom(group,course,signal);
    const productIds=new Set(members.map(({teacher})=>teacher.id));
    if(message.groupTeacherIds?.some(id=>!productIds.has(id)))
      throw Object.assign(Error('选中的老师已不在本群，请重新点名发送。'),{code:'GROUP_ROSTER_CHANGED'});
    if(draining.has(room.id))throw Object.assign(Error('还有老师正在结束上一轮，请稍后继续。'),{code:'GROUP_BUSY'});
    const agent=await raceGroupSignal(bots.resolveAgent(bots.sessionOfRoom(room)),signal);
    const book='group-'+room.id;
    const records=()=>bots.ledger.records(book);
    // Native scheduled prompts can speak in the room but cannot acquire the
    // file-writing tools of a student request or authorized adviser delivery.
    const studentRequest=message.role==='user' || message.source?.kind==='advisor-post';
    const workDir=studentRequest && store.dataDir && path.join(await realpath(store.dataDir),'harness','room-work',group.id);
    if(workDir){
      await mkdir(workDir,{recursive:true});
      if(await realpath(workDir)!==workDir)throw Error('群工作目录必须是学习空间里的实际目录。');
    }
    const nativeFile = file => {
      if(!/^sha256:[a-f0-9]{64}$/.test(file.attachmentId))return;
      const relativePath=path.relative(store.dataDir,ctx.attachments.fileHostPath(file));
      if(path.isAbsolute(relativePath) || relativePath.split(path.sep).includes('..'))throw Error('群附件不在当前学习空间。');
      return {id:file.attachmentId,name:file.name,size:file.bytes,sha256:file.attachmentId.slice(7),relativePath,
        mime:materialMimeTypes[path.extname(file.name).toLowerCase()]??'application/octet-stream',groupDelivery:true};
    };
    const inputFiles=new Map(), commandFiles=new Set();
    const rememberInput=(file,forCommand)=>{
      const filename=materialEvidencePath(store.dataDir,file);
      if(!filename)return;
      inputFiles.set(filename,file);
      if(forCommand)commandFiles.add(filename);
    };
    for(const row of store.getMessages?.(group.id)??[])
      for(const file of row.attachments??[])rememberInput(file,false);
    for(const file of message.attachments??[])rememberInput(file,true);
    const ledgerLength=records().length;
    const resuming=run.groupCursor!==undefined || run.groupBookOffset!==undefined;
    if(resuming && (!Number.isSafeInteger(run.groupCursor) || run.groupCursor<0 ||
        !Number.isSafeInteger(run.groupBookOffset) || run.groupBookOffset<0 || run.groupBookOffset>ledgerLength))
      throw Object.assign(Error('这轮群聊缺少有效的续接位置。请从群聊重新发送。'),{code:'GROUP_CURSOR_INVALID'});
    const start=resuming?run.groupCursor:Math.max(room.seq??0,bots.ledger.lastSeq(book));
    const offset=resuming?run.groupBookOffset:ledgerLength;
    const byId=new Map(members.map(m=>[m.bot.id,m.teacher]));
    const selected=message.contextReferences||[];
    const picked=new Set(message.groupTeacherIds ?? selected.filter(ref=>ref.type==='teacher').map(ref=>ref.id));
    const named=members.filter(({teacher})=>picked.has(teacher.id)).map(m=>m.bot.id);
    const initial=named.length?named:[room.admin||memberIds[0]];
    const queuedIds=new Set([...(run.groupQueuedBotIds??[]),...initial]);
    const stops=run.groupStops||[];
    const inspect=()=>readOutcome(records().slice(offset),[...queuedIds].filter(id=>byId.has(id)),members,stops);
    const outcome=inspect();
    const names=new Map(members.map(({teacher,bot})=>[bot.name,teacher.name]));
    const nativeNames=new RegExp([...names.keys()].sort((a,b)=>b.length-a.length).map(name=>RegExp.escape(name)).join('|'),'g');
    const publicText=text=>visibleAssistantText(text).replace(nativeNames,name=>names.get(name));
    const save=async line=>{
      if(!line.seq||line.seq<=start||line.kind||!(line.text||line.files?.length)||!byId.has(line.botId))return;
      const teacher=byId.get(line.botId);
      const attachments=(line.files??[]).map(nativeFile).filter(Boolean);
      if(attachments.length)await bots.ledger.written(book);
      let text=line.text??'';
      for(const file of [...attachments].reverse()){
        const hint='[File "'+file.name+'" ('+file.size+' bytes) attached]';
        if(text===hint || text.endsWith('\n'+hint))text=text.slice(0,-hint.length).trimEnd();
      }
      text=publicText(text);
      await onReply({id:'group-line-'+group.id+'-'+line.seq,role:'assistant',authorName:teacher.name,authorTeacherId:teacher.id,
        text,...(attachments.length?{attachments}:{}),createdAt:new Date(line.time).toISOString()});
      return Boolean(text.trim()||attachments.length);
    };
    const saveGoalReceipts=async()=>{
      const notices=records().slice(offset).filter(line=>
        line.seq>start&&line.kind==='notice'&&line.reason==='goal'&&goalEventText.has(line.event));
      if(!notices.length)return;
      // The ledger and the room's current goal are saved separately by DS Bot.
      await bots.save({required:true});
      for(const line of notices){
        const text=[goalEventText.get(line.event),line.title&&publicText(line.title)].filter(Boolean).join(' · ');
        await onReply({id:'group-goal-'+group.id+'-'+line.seq,role:'system',source:{kind:'group-goal-receipt',event:line.event},text,createdAt:new Date(line.time).toISOString()});
      }
    };
    const finish=async result=>{
      await store.updateRun(run.id,{groupPendingTeacherIds:result.pending.map(id=>byId.get(id)?.id).filter(Boolean)});
      if(result.pending.length)throw Object.assign(Error(publicText(result.error||'还有群成员未完成这条消息，可重试继续。')),
        {code:'GROUP_MEMBERS_PENDING'});
      if(!result.hasReply)await onReply({id:'group-pass-'+message.id,role:'system',text:'本轮没有老师补充。可以 @ 一位老师继续。'});
    };
    if(resuming){
      for(const line of records().slice(offset))await save(line);
      if(!outcome.pending.length){
        await bots.ledger.written(book);
        await saveGoalReceipts();
        return finish(outcome);
      }
    }
    await store.updateRun(run.id,{groupCursor:start,groupBookOffset:offset,groupQueuedBotIds:[...queuedIds],
      groupPendingTeacherIds:outcome.pending.map(id=>byId.get(id)?.id).filter(Boolean)});
    const ids=outcome.pending;
    const model=await ctx.llm?.resolveModelInfo(route.provider,route.model).catch(()=>null);
    const policy=createGroupPolicy({context:Math.max(1000,(model?.context?.contextWindow??81920)-(model?.defaultMaxTokens??0))});
    const question=message.source?.kind==='advisor-post'?'班主任应学生要求转达：'+message.text:message.text;
    const refs=(message.references??[]).map(ref=>referencePrompt(ref,supportsImages));
    const files=(message.attachments??[]).filter(file=>!file.mime?.startsWith('image/'));
    const paths=files.map(file=>materialEvidencePath(store.dataDir,file));
    const handles=files.map((file,index)=>paths[index]
      ?directAttachmentPrompt({...file,path:paths[index]})
      :'附件《'+file.name+'》 · 附件编号 '+file.id);
    let available=Math.max(0,Math.floor(policy.chars/4)-[question,...refs,...handles].join('\n').length);
    const excerpts=[];
    for(const file of files){
      if(file.directUpload || !file.text)continue;
      const text=file.text.slice(0,available);
      available-=text.length;
      if(text)excerpts.push('附件《'+file.name+'》正文节选：\n'+text);
      if(text.length<file.text.length)
        excerpts.push('用 read_course_material 的 fileId='+file.id+'、offset='+text.length+' 续读本轮附件。');
    }
    const text=[question,...handles,...refs,...excerpts].filter(Boolean).join('\n\n');
    const images=[];
    const pictures=verifiedImages
      ? [...verifiedImages.filter(image=>image.source==='attachment'),...verifiedImages.filter(image=>image.source==='reference')]
      : [...(message.attachments||[]).filter(f=>f.mime?.startsWith('image/')),...(message.references||[]).filter(r=>r.imagePath&&supportsImages).map(r=>({path:r.imagePath,mime:r.imageMime,name:r.name}))];
    if(pictures.length&&!supportsImages)throw Error('本次群消息附有图片，请选择支持图片的模型后重试。');
    for(const file of pictures)images.push(await ctx.attachments.saveImage({data:file.data??await readFile(file.path),mediaType:file.mime,name:file.name}));
    const attemptOffset=records().length;
    const memberInference=new Map();
    let pending=Promise.resolve(),writeError,published=false,latestReply;
    const off=bots.onRoomLine((target,line)=>{
      if(target.id!==room.id)return;
      const inference=memberInference.get(line.botId);
      pending=pending.then(async()=>{
        if(!await save(line))return;
        published=true;
        if(inference?.status==='ready' && (!latestReply || inference.observedAt>latestReply.observedAt))latestReply=inference;
      }).catch(error=>{writeError??=error;});
    });
    const deliveries = new Set();
    lateDeliveries.set(room.id, deliveries);
    const mounted=new Set(),disposers=[];
    const isPass=text=>/^\s*(?:\[pass\]|【pass】|\(pass\)|（pass）|pass[.。!！]?)\s*$/i.test(text);
    // A native successor can start its first request before the delivery hook.
    disposers.push(ctx.on('llm/stream',async function*(options,next){
      const owner=bots.groupOwners.get(options.sessionId);
      if(owner?.roomId===room.id && !options.purpose){
        if(!byId.has(owner.botId))throw Error('群成员已变化，请在当前课程群重试。');
        roomMounts.get(room.id)?.(await bots.resolveAgent(options.sessionId));
      }
      yield*next();
    }));
    if(onInference)disposers.push(ctx.on('llm/stream',async function*(options,next){
      const owner=bots.groupOwners.get(options.sessionId);
      if(owner?.roomId!==room.id || !byId.has(owner.botId) || options.purpose ||
        options.provider!==route.provider || options.model!==route.model){yield*next();return;}
      let text='',receivedBlocks=false;
      for await(const chunk of next()){
        if(chunk.type==='block-start')receivedBlocks=true;
        if(chunk.type==='block-end' && chunk.block.type==='text')text+=chunk.block.text;
        if(chunk.type==='finish'){
          const {kind,failure}=chunk.reason;
          const status=kind==='error' && unauthorizedGroupRequest(failure,route.provider,receivedBlocks) ? 'unauthorized'
            : kind==='stop' && text.trim() && text.trim()!==handoffAck && !isPass(text) ? 'ready' : 'other';
          memberInference.set(owner.botId,{status,observedAt:new Date().toISOString()});
        }
        yield chunk;
      }
    }));
    const sharedDocuments={
      handoff:store.getHandoff?.(course.id,{includeAgreements:false})??'',
      course:store.readAgreementFile?.('course',course.id)?.markdown??'',
      global:store.readAgreementFile?.('global')?.markdown??'',
    };
    const selectedReferences=selectionContext(store,selected);
    const sharedRecords=selectedLearningRecords(store,store.getTeacher(group.id),selected)
      .map(({recordId,courseId,revision,question,studentAttempt})=>({
        recordId,courseId,revision,document:JSON.stringify({question,studentAttempt}),
      }));
    const readContext={
      name:'read_shared_course_context',
      description:'续读本群的共享交接和学习约定，或学生在本轮引用的对象。按返回的 nextOffset 继续。',
      parameters:{type:'object',properties:{section:{type:'string',enum:['handoff','course','global']},
        referenceId:{type:'string'},offset:{type:'integer',minimum:0}},additionalProperties:false},
      execute({section='handoff',referenceId,offset=0}){
        if(!Number.isSafeInteger(offset)||offset<0)throw Error('请使用回执里的下一页位置。');
        let document;
        if(referenceId!==undefined){
          const record=sharedRecords.find(item=>item.recordId===referenceId);
          if(record)document=record.document;
          else{
            const ref=selectedReferences.find(item=>item.id===referenceId);
            if(!ref)throw Error('只能续读学生在这条消息引用的对象。');
            const {summary,recent,description}=ref;
            document=JSON.stringify({summary,recent,description});
          }
        }else{
          if(!Object.hasOwn(sharedDocuments,section))throw Error('请选择共享的交接或学习约定。');
          document=sharedDocuments[section];
        }
        return contextPage(document,offset,policy.chars);
      },
    };
    const memberAllowed = owner => byId.has(owner.botId) && room.members.includes(owner.botId) &&
      store.getTeacher(group.id).teacherIds.includes(byId.get(owner.botId).id);
    let publications=Promise.resolve();
    function fileScope(owner){
      if(!workDir || signal.aborted || !memberAllowed(owner))return;
      return {
        workDir,
        async inputs(name,args,toolSignal){
          const filename=args.file_path;
          const reading=['read','read_image'].includes(name) && typeof filename==='string';
          const direct=reading && inputFiles.get(filename);
          if(reading && !direct && path.isAbsolute(filename) && path.normalize(filename)===filename){
            const parent=[...inputFiles].find(([root,file])=>file.directory && filename.startsWith(root+path.sep));
            if(parent){
              const [root,file]=parent;
              const entry=await directoryEntry(file,path.relative(root,filename));
              if(entry.filename===filename){
                const result=await verifyEvidenceFile(store.dataDir,filename,entry.sha256);
                if(result.problem)throw Error('群消息里的原件：'+result.problem+'。');
                commandFiles.add(root);
                return [filename];
              }
            }
          }
          const filenames=name==='bash'?[...commandFiles]:direct?[filename]:[];
          const verified=[];
          for(const filename of filenames){
            toolSignal.throwIfAborted();
            const file=inputFiles.get(filename);
            const result=file.directory
              ? await verifyUploadedDirectory(store.dataDir,file,toolSignal).then(()=>({}))
              : await verifyEvidenceFile(store.dataDir,filename,file.sha256);
            if(!result.problem){
              verified.push(filename);
              commandFiles.add(filename);
            }
            else if(name!=='bash')throw Error('群消息里的原件：'+result.problem+'。');
          }
          return verified;
        },
        deliverFile({path:filename,description},exec){
          const task=publications.then(async()=>{
            exec.signal.throwIfAborted();
            if(!memberAllowed(owner))throw Error('请按学生在当前群中的要求交付文件。');
            const source=path.resolve(workDir,filename);
            const relative=path.relative(workDir,source);
            if(!relative || relative.split(path.sep).includes('..') || await realpath(source)!==source ||
                isCredentialMaterialName(path.basename(source)) || path.basename(source).startsWith('.'))
              throw Error('请交付在本群工作目录中生成的普通文件。');
            const file=await open(source,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
            let ref;
            try{
              if(!(await file.stat()).isFile())throw Error('请提供一个实际文件。');
              ref=await ctx.attachments.saveFileStream({name:path.basename(source),
                data:file.createReadStream({autoClose:false,signal:exec.signal}),signal:exec.signal});
            }finally{await file.close();}
            exec.signal.throwIfAborted();
            if(!memberAllowed(owner))throw Error('当前老师已不在本群。');
            const posted=line=>line.botId===owner.botId && line.files?.some(file=>file.attachmentId===ref.attachmentId && file.name===ref.name);
            let line=records().slice(offset).find(posted);
            if(!line){
              // DS Bot publishes to the room ledger and makes the same file
              // visible to peers without scheduling another speaker.
              let off;
              const publication=new Promise(resolve=>{
                off=bots.onRoomLine((target,line)=>{if(target.id===room.id && posted(line))resolve(line);});
              });
              try{
                await bots.postToRoom(room,bots.botOf(owner.botId),description?.trim()??'',{quiet:true,member:true},[ref]);
                line=records().slice(offset).find(posted)??await raceGroupSignal(publication,exec.signal);
              }finally{off();}
            }
            await pending;
            if(writeError)throw writeError;
            const index=line.files.findIndex(file=>file.attachmentId===ref.attachmentId && file.name===ref.name);
            const messageId='group-line-'+group.id+'-'+line.seq;
            if(!store.getMessage(group.id,messageId)?.attachments?.[index])
              throw Error('群附件尚未写入消息，请重试这轮交付。');
            return {name:ref.name,size:ref.bytes,sha256:ref.attachmentId.slice(7),
              url:'/api/teachers/'+encodeURIComponent(group.id)+'/messages/'+encodeURIComponent(messageId)+'/attachments/'+index};
          });
          publications=task.catch(()=>{});
          return task;
        },
      };
    }
    const deliveryTool={
      name:'deliver_file',
      description:'将本群工作目录里已经制作好的文件作为一条群消息交付。学生要求文件时使用，传实际文件路径，核对成功回执后再向学生说明。群交付不登记为课程资料。若路径不存在或权限不符，按回执修正。',
      parameters:{type:'object',properties:{path:{type:'string',description:'本群工作目录里的成品路径'},
        description:{type:'string',description:'随文件发送的可选说明'}},required:['path'],additionalProperties:false},
    };
    roomMounts.set(room.id,(agent,files)=>{
      const owner=bots.groupOwners.get(agent?.id);
      if(owner?.roomId===room.id && workDir && memberAllowed(owner)){
        for(const ref of files??[]){
          const file=nativeFile(ref);
          if(file)rememberInput({...file,path:path.join(store.dataDir,file.relativePath)},true);
        }
      }
      if(bots.groupOwners.get(agent?.id)?.roomId===room.id&&!mounted.has(agent)){
        mounted.add(agent);
        const member=byId.get(bots.groupOwners.get(agent.id).botId);
        if(member)disposers.push(mountLessonHelper({agent,store,teacher:member,runId:run.id,signal,subagents:ctx.subagents,route}));
        for(const tool of [...tools,readContext,...(workDir?[{...deliveryTool,
          execute:(args,exec)=>fileScope(owner)?.deliverFile(args,exec)??Promise.reject(Error('当前老师已不在本群。'))
        }]:[])]){
          const dispose=agent.ctx.tools.register({name:tool.name,description:tool.description,parameters:tool.parameters,
            output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},
            async execute(args,exec){
              signal.throwIfAborted();
              const value = await tool.execute(args,{...exec,deliverPageImage:pageImageDelivery?.(supportsImages,exec)});
              return JSON.stringify(value);
            }});
          disposers.push(dispose);
        }
      }
    });
    const context=ctx.systemPrompt.context({name:'mindalong-room-'+group.id,order:100,interpolate:false,required:true,text:({agent:memberAgent})=>{
      const owner=bots.groupOwners.get(memberAgent?.id);if(owner?.roomId!==room.id)return '';
      const self=byId.get(owner.botId);
      const charShare=Math.max(1,Math.floor(policy.chars/4));
      const documents=Object.fromEntries(Object.entries(sharedDocuments).map(([key,content])=>[key,contextPage(content,0,charShare)]));
      let remaining=charShare;
      const references=selectedReferences.map(({summary,recent,description,...ref})=>{
        const projection=contextPage(JSON.stringify({summary,recent,description}),0,remaining);
        remaining-=projection.content.length;
        return {...ref,...projection};
      });
      const records=sharedRecords.map(({recordId,courseId,revision,document})=>{
        const projection=contextPage(document,0,remaining);
        remaining-=projection.content.length;
        return {recordId,courseId,revision,...projection};
      });
      const peerIds=new Set(policy.peers(owner.botId,room,{slots:ids.map(id=>({id,status:'waiting'}))}));
      return '这是学生的课程群《'+group.name+'》。群工具可省略群名，也可用当前群编号 '+group.id+'。你是'+(self?.name||'课程老师')+'。用中文回答。分工：'+(self?.description||'按眼下的学习任务提供帮助')+'。群内称呼与点名方式：'+members.filter(({bot})=>peerIds.has(bot.id)).map(({teacher,bot})=>teacher.name+'（@'+bot.name+'）').join('、')+'。共享课程约定与进度：\n'+JSON.stringify(documents)+'\n本轮学生引用的对象：'+JSON.stringify(references)+'\n本轮学生引用的学习记录：'+JSON.stringify(records)+'\n有 nextOffset 时可用 read_shared_course_context 读取后续内容，选择原 section 或 referenceId。'+'\n需要另一位成员接话时，可用 list_bots 查询本群的公开分工与唯一点名。同名时按分工选择，把返回的 mention 原样写入发言。使用群里和课程共享的信息。历史附图中标为 read by 的段落是当时另一模型的转述，判断视觉细节需要以本次能看到的原图为据。'
        +'\n'+localFileInstructions+' 以实际工具结果报告操作完成情况。失败的操作如实说明，合适时可按回执修正后再试。'
        +(workDir?'\n本群工作目录：'+workDir+'。学生要求提供成品时，用文件和命令工具在这里制作、检查，再用 present 或 deliver_file 交付。交付会在群里生成你署名的附件消息。可以单发附件。输入原件只读。':'')
        +'\n回应同伴时先确定争议落在哪一步。从原题、定义或原始材料独立核对，保留已有依据的步骤。对照两种说法时使用一致的条件和范围。局部证据只能支持相应范围内的结论。引用原文时保留句段前后顺序，明确区分材料直接支持的事实和进一步推断。'
        +'\n引用局部证据时，说明它怎样支持你的判断。举例、证明和仍需查证的推测要说清。若核验推翻了自己的旧说法，点出应订正的那句话，让学生知道最终采用哪项结论。';
    }});
    let stopped,queueWrites=Promise.resolve(),queueError;
    const remember=members=>{
      const before=queuedIds.size;
      for(const id of members)if(byId.has(id))queuedIds.add(id);
      if(before===queuedIds.size)return;
      const list=[...queuedIds];
      queueWrites=queueWrites.then(()=>store.updateRun(run.id,{groupQueuedBotIds:list})).catch(error=>{queueError??=error;});
    };
    bots.mentoryGroupScopes.set(room.id,{policy,queued:remember,files:fileScope,
      memory:{runId:run.id,teacherId:group.id,messageId:message.id,signal}});
    const stop=()=>{
      stopped??=(async()=>{
        const round=[...bots.roomProgress.values()].find(r=>r.roomId===room.id&&r.slots?.length);
        if(round){
          stops.push({at:records().length-offset,passed:round.slots.filter(s=>s.status==='passed').map(s=>s.id),
            pending:round.slots.filter(s=>!['posted','passed'].includes(s.status)).map(s=>s.id)});
        }
        bots.stopRoomRound?.(room.id);
        await store.updateRun(run.id,{groupStops:stops,groupPendingTeacherIds:inspect().pending.map(id=>byId.get(id)?.id).filter(Boolean)});
        await bots.stopRoomWork(room.id).catch(()=>{});
        await Promise.allSettled([...bots.roomRounds(room.id),...deliveries]);
        await bots.ledger.written(book);
        await queueWrites;
        await store.updateRun(run.id,{groupStops:stops,groupPendingTeacherIds:inspect().pending.map(id=>byId.get(id)?.id).filter(Boolean)});
      })();
      draining.set(room.id,stopped);
      void stopped.catch(()=>{});
    };
    signal.addEventListener('abort',stop,{once:true});
    roomModels.set(room.id,route);
    try{
      signal.throwIfAborted();
      const post={text,mentions:{ids},...(images.length?{images}:{})};
      if(outcome.opener){
        // Native logged posts reuse the student's original ledger line, while
        // the reference makes the task explicit for a member that saw it before.
        post.logged=outcome.opener.seq;
        post.references=[{labels:[],text:'请接着处理学生的原消息：'+text}];
      }
      bots.roomInbox.set(room.id,[...(bots.roomInbox.get(room.id)||[]),post]);
      await relay.execute({roundId:run.id},{agent,callId:run.id,signal});
      do{
        signal.throwIfAborted();
        await raceGroupSignal(Promise.all(bots.roomRounds(room.id)),signal);
        await delay(15,undefined,{signal});
      }while(deliveries.size||agent.status!=='idle'||bots.roomActive(room.id)||bots.workingInRoom(room).length||bots.roomBatchPending(room.id));
      await raceGroupSignal(pending,signal);
      await queueWrites;
      if(queueError)throw queueError;
      if(writeError)throw writeError;
      await bots.ledger.written(book);
      await saveGoalReceipts();
      const result=inspect();
      // Infer from this attempt's primary member requests and durable public
      // replies. Replayed lines and auxiliary model calls carry no evidence.
      if(onInference && !signal.aborted){
        if(!result.pending.length && latestReply)onInference(latestReply);
        if(result.pending.length && !published){
          const failures=new Set(records().slice(attemptOffset)
            .filter(line=>line.reason==='failed' && (line.status===401 || line.status===undefined && line.code==='AUTH'))
            .map(line=>line.about));
          const observations=[...memberInference.values()];
          if(result.pending.every(id=>failures.has(id) && memberInference.has(id)) &&
            observations.every(inference=>inference.status==='unauthorized')){
            onInference(observations.reduce((latest,next)=>next.observedAt>latest.observedAt?next:latest));
          }
        }
      }
      await finish(result);
    }finally{
      if(signal.aborted)stop();
      signal.removeEventListener('abort',stop);
      const cleanup=async()=>{
        bots.mentoryGroupScopes.delete(room.id);
        roomModels.delete(room.id);
        lateDeliveries.delete(room.id);
        off();context();roomMounts.delete(room.id);for(const dispose of disposers)dispose();
        await pending;
      };
      if(stopped){
        const settled=stopped.then(cleanup,cleanup).finally(()=>draining.delete(room.id));
        const barrier=new AbortController();
        try{await Promise.race([settled,delay(500,undefined,{signal:barrier.signal})]);}
        finally{barrier.abort();}
      }else await cleanup();
    }
  }
  return Object.assign(runGroup, { ensureRoom });
}
