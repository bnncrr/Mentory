const checkpointClose = 'compaction/end';
const handoffInput = event => event.type==='user/message' && event.data?.source?.kind==='bot' &&
  event.data.source.role==='handoff' && event.data.source.handoff===true;
const productInputId = event => event.type==='user/message' && event.data?.source?.kind==='user' ? event.data.source.rpcId : undefined;
async function readThrough(ctx,sessionId,seq,maxMessages,signal) {
  const page=await ctx.sessionController.page({address:{kind:'session',sessionId},throughSeq:seq,maxMessages},signal);
  return page.records.map(record=>record.event);
}

export function withClassroomContinuityInstructions(options) {
  if(options.purpose!=='compaction')return options;
  const message=options.messages.at(-1);
  const block=message?.content?.[0];
  if(block?.type!=='text' || !/^You are now writing a (?:checkpoint|handoff note)/.test(block.text))return options;
  const text=block.text+'\n\n课堂接续需留下当前题号和资料或板书页编号、学生最后亲自确认的一步、仍未解决的问题与可回查的原话锚点。只有学生原话或对应工具回执支持时才确定这些内容。一次性的选择只注明当时的适用范围。学习安排和教学约定以接续时工作区的最新版本为准。';
  return {...options,messages:[...options.messages.slice(0,-1),{...message,content:[{...block,text},...message.content.slice(1)]}]};
}

export function nativeContinuityReceipts(ctx,teacherId,signal) {
  const observed=new Map();
  const originalInputs=new Map();
  return {
    observe(session,event){
      const messageId=productInputId(event);
      if(messageId && !originalInputs.has(messageId))originalInputs.set(messageId,{session,seq:event.seq});
      if(event.type!==checkpointClose && !handoffInput(event))return;
      const key=[teacherId,session.id,event.seq].join(':');
      observed.set(key,{session,seq:event.seq,type:event.type});
    },
    async collect(finalSession,originSessionId,evidence){
      if(!observed.size)return [];
      const flush=async session=>{if(session.id!==finalSession.id)await ctx.sessions.flush(session);};
      const original=originalInputs.get(evidence.studentMessageId);
      let originalMessage;
      if(original){
        await flush(original.session);
        const records=await readThrough(ctx,original.session.id,original.seq,1,signal);
        if(records.some(event=>event.seq===original.seq && productInputId(event)===evidence.studentMessageId)){
          originalMessage={...evidence,studentSessionId:original.session.id,studentSeq:original.seq};
        }
      }
      const receipts=[];
      for(const [key,{session,seq,type}] of observed){
        if(type!==checkpointClose && (session.id!==finalSession.id || session.id===originSessionId))continue;
        await flush(session);
        const records=await readThrough(ctx,session.id,seq,4,signal);
        const persisted=records.find(event=>event.seq===seq && event.type===type);
        if(!persisted)continue;
        const common={type:'status',teacherId,sessionId:session.id,upstreamSeq:seq,continuityId:key,...originalMessage};
        if(handoffInput(persisted)){
          receipts.push({...common,status:'part_ready',previousSessionId:originSessionId});
          continue;
        }
        const {compactionId,error}=persisted.data;
        if(error){
          receipts.push({...common,status:'compaction_retryable',compactionId});
          continue;
        }
        const summary=records.find(event=>event.type==='compaction/summary' && event.data?.compactionId===compactionId);
        if(summary)receipts.push({...common,status:'compacted',compactionId,summarySeq:summary.seq});
      }
      return receipts;
    },
  };
}
