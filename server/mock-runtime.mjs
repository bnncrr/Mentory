// Deterministic transport used only by explicit MENTORY_MOCK=1 tests/demo.
export function createMockRuntime() {
  return {
    async runGroup({group,message,signal,onReply}){
      const selected=message.groupTeacherIds ?? (message.contextReferences||[]).filter(ref=>ref.type==='teacher').map(ref=>ref.id);
      for(const id of selected.length?selected:group.teacherIds.slice(0,1)){
        signal.throwIfAborted();
        await onReply({id:'reply-'+message.id+'-'+id,role:'assistant',authorTeacherId:id,authorName:message.contextReferences?.find(ref=>ref.id===id)?.name||'课程老师',text:'我们在群里一起看这条问题。'});
      }
    },
    async runTurn({teacher,messages,board,tools,signal,onEvent,delegation,continuation,scope}) {
      const text = messages.filter(m=>['user','system'].includes(m.role)).at(-1)?.text || '';
      const wait = ms => new Promise((resolve,reject)=>{
        signal?.throwIfAborted();
        const timer = setTimeout(resolve,ms);
        signal?.addEventListener('abort',()=>{clearTimeout(timer);reject(signal.reason || new Error('已取消'));},{once:true});
      });
      if (text.includes('[[fail]]')) throw new Error('测试模型连接失败，请稍后重试。');
      await wait(text.includes('[[slow]]')?15000:150);
      if(continuation){
        const answer='先回到原问题，核对你当时提交的条件。';
        onEvent?.({type:'delta',text:answer});
        return {text:answer,usage:{totalTokens:0}};
      }
      const call = async (name,args) => {
        const tool = tools.find(t=>t.name===name);
        if (!tool) throw new Error(`Missing mock tool: ${name}`);
        onEvent?.({type:'tool',name});
        return tool.execute(args);
      };
      const consult=text.match(/\[\[consult:(.+):(normal|slow|repeat)\]\]/);
      if(teacher.id==='advisor'&&consult){const args={courseId:consult[1],question:'请核对本课待续内容'+(consult[2]==='slow'?' [[slow]]':'')};await call('consult_teacher',args);if(consult[2]==='repeat')await call('consult_teacher',args);}
      if (delegation && teacher.id !== 'advisor') {
        const progress = await call('course_progress',{});
        const answer = [progress.syllabus,progress.practice].filter(Boolean).join('\n') || '本课还没有记录待续的位置。';
        onEvent?.({type:'delta',text:answer});
        return {text:answer,sessionId:`mock-${teacher.id}`,botId:`mock-${teacher.id}`};
      }
      if (teacher.id !== 'advisor' && !scope?.boardLocked) {
        const page=board?.pages.find(page=>page.id===board.currentPageId);
        const frozen=page?.teacherAppendOnly || page?.ink?.length || page?.notes?.length;
        await call('board_write',{markdown:'先保留你的原答，再根据课程材料继续。',
          ...(!frozen && {title:'从你的尝试开始',blockId:'mock-main'})});
      }
      const answer = teacher.id==='advisor' ? '我们先确定目标与时间。你可以新建课程，上传讲义或作业；我会和各科私教一起跟进。' : '先说说你在这一步的想法。黑板保留了当前内容，你可以圈画、写下尝试，或调整教具参数，再发送给我。';
      onEvent?.({type:'delta',text:answer});
      return {text:answer,usage:{totalTokens:0},sessionId:`mock-${teacher.id}`,botId:`mock-${teacher.id}`};
    },
    async rollover(teacher) { return {sessionId:`mock-${teacher.id}-${Date.now()}`}; },
    async close() {},
  };
}
