import { planAddress, planResource } from './planning.mjs';
import {directoryEntries} from '../public/material-index.js';
import {browseDirectory, directoryAction, directoryTrash} from './library-directory.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { widgetCapabilities } from './graph-widget.mjs';
import { reviseWidgetLabels } from './widget-labels.mjs';
import { teachingWidget } from './widgets.mjs';
import { resolveHelperWidget } from './runtime/lesson-helper.mjs';
import { deliverMaterial, readMaterialText, registerCourseMaterials } from './materials.mjs';
import { materialExtraction } from './material-types.mjs';
import { materialText, pdfPageImage, readPage, readTextWindow } from './reader.mjs';
import {readTeachingBoard} from './board-history.mjs';
import {classroomExchangePage,learningOrigin,learningRevision} from './learning.mjs';
import {classroomSceneTypes} from './classroom-artifact.mjs';
import {readFile} from 'node:fs/promises';
import katex from 'katex';

const obj = properties => ({type:'object',properties,additionalProperties:false});
const str = description => ({type:'string',description});
const array = items => ({type:'array',items});
const observationsBySession=new WeakMap();
function observations(session) {
  if(!observationsBySession.has(session))observationsBySession.set(session,new Map());
  return observationsBySession.get(session);
}
const subtreeActions=new Set(['moveFolder','liftFolder','trashFolder','restoreFolder']);
export const boardWidgetTargetParameters={
  blockId:str('稳定教具 id；修订时沿用原块'),
  pageId:str('页 id；修订原卡时沿用原页'),

};
const planTimes = {
  scheduledDate:str('商定在哪天做，YYYY-MM-DD，空串清除'),
  dueDate:str('约定的最迟完成日，YYYY-MM-DD，空串清除'),
  dateLabel:str('尚未定到具体某天的时间原话，可与截止日并存'),
};
const planItems = array({type:'object',properties:{
  id:str('修改时沿用原条目编号；新条目可自选唯一编号供子项引用'),
  title:str('学生想做、要完成或希望慢慢达成的一件事'),
  ...planTimes,courseId:str('已存在的关联课程编号'),duration:{type:'number',description:'预计分钟数'},
  parentId:str('属于另一条时填上级编号；独立条目可省略'),done:{type:'boolean'},
},additionalProperties:true});

const planParameters = obj({
  items:planItems,
  move:obj({id:str('移动的条目编号，其下各项随行'),beforeId:str('插在这个同级条目前；省略时排到本层末尾'),parentId:str('新上级编号；空串表示顶层。省略时取 beforeId 所在层，如亦无 beforeId 则保持原层')}),
  removeIds:array(str('明确需要移除的任务编号'))
});

function checkPlanItemFields(items, plan) {
  const byId = new Map(plan.items.map(item => [item.id, item]));
  for (const [index, item] of items.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const original = byId.get(item.id) ?? {};
    for (const key of Object.keys(item)) {
      if (Object.hasOwn(planItems.items.properties, key) || Object.hasOwn(original, key)) continue;
      throw Object.assign(new Error(`第 ${index + 1} 项学习安排的字段「${key}」无法识别。请使用工具字段，例如计划日 scheduledDate、截止日 dueDate。`), {status:400});
    }
  }
}

const digest = x => createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0,18);
const materialReceipt = m => ({id:m.id,name:m.name,courseId:m.courseId,url:m.url,pages:m.pages,extractionStatus:m.extractionStatus,
  extraction:materialExtraction(m),duplicate:m.duplicate,
  registered:m.registered,skipped:m.skipped,failed:m.failed});
const consultationReads = new Set(['read_agreement','course_progress','read_course_material','learning_history']);

function writtenSolution(work, lines) {
  if (lines === undefined) return work;
  if (work !== undefined || !Array.isArray(lines) || !lines.length) {
    throw Error('请用 lines 逐行列式，或用 work 提交书面作答，两种形式选一种。');
  }
  // Validate the whole derivation before saving either half of the page.
  let length = 0;
  return lines.map((line, index) => {
    if (typeof line !== 'string' || !line.trim()) throw Error('第 '+(index+1)+' 行公式为空。');
    let tex = line.trim();
    if (tex.startsWith('$$') && tex.endsWith('$$')) tex = tex.slice(2,-2).trim();
    if (tex.startsWith('\\[') && tex.endsWith('\\]')) tex = tex.slice(2,-2).trim();
    length += tex.length + 8;
    if (length > 120000) throw Error('书面作答过长，请按独立题目分开。');
    if (!tex || tex.includes('$$')) throw Error('请把第 '+(index+1)+' 行拆成各自独立的公式。');
    try { katex.renderToString(tex, {displayMode:true, throwOnError:true, strict:'ignore'}); }
    catch (error) { throw Error('请修正第 '+(index+1)+' 行公式：'+error.message.slice(0,220)); }
    return '$$\n'+tex+'\n$$';
  }).join('\n\n');
}

function newProblemPage(board, current, {title, pageId}, id) {
  const occupied = current.teacherAppendOnly || current.blocks.length || current.ink?.length || current.notes?.length;
  if (!pageId && occupied) {
    const page = {id,title:title || '课堂练习',width:1000,height:720,blocks:[],ink:[],notes:[]};
    board.pages.push(page);
    return page;
  }
  if (!current.teacherAppendOnly && (title || !occupied)) current.title = title || '课堂练习';
  return current;
}

function leadingStatement(page) {
  return page?.blocks.find(block=>block.boardRole==='statement');
}

const problemStatementPrefix = 'problem-statement-';

function verifyProblemReceipt(saved, receipt) {
  const page = saved.pages.find(p => p.id === receipt.pageId);
  const visible = new Set(page?.blocks.map(block => block.id));
  const ids = [receipt.statementBlockId, receipt.stepBlockId, receipt.workBlockId].filter(Boolean);
  if (!ids.every(id => visible.has(id))) {
    throw Error('这次板书已保存过，之后有内容被移除。请用 board_read 核对，再按学生要求接续。');
  }
}

export function teachingTools({store,teacher,course,run,signal,emit,consultTeacher,forwardRequest,postGroup,verifyWidget,renderSubmittedRegion,classroomTarget}) {
  const readPlan=()=>store.getModelPlan?.()??store.getPlan?.();
  let planVersion=teacher.id==='advisor'?readPlan()?.updatedAt:undefined;
  const consultedMaterials=new Map();
  const searchExcerpts=new Map();
  const guidanceRead = new Map();
  const learningRead = new Map();
  const directStudentMessage = () => {
    const message=store.getMessage?.(teacher.id,run.userMessageId);
    if(run.delegation || message?.role!=='user' || message.source?.kind==='delegation') {
      throw Error('请由学生在当前私聊直接提出这项变更。');
    }
    return message;
  };
  function studentMaterial(args,move=false){
    const student=directStudentMessage();
    const target=store.getCourse(args.courseId);
    const selected=new Set([student.courseReference?.id,...(student.contextReferences??[])
      .filter(ref=>ref.type==='course').map(ref=>ref.id)].filter(Boolean));
    if(!selected.size){
      const text=student.text?.normalize('NFKC');
      for(const entry of store.getCourseDirectory()){
        if(text?.includes(entry.name.normalize('NFKC')))selected.add(entry.id);
      }
    }
    if(!student.text?.trim() || (!move && selected.size!==1) || !selected.has(target.id) || target.archived)
      throw Error('请核对学生这条消息明确指定的在学课程。');
    const upload=student.attachments?.find(file=>file.id===args.materialId);
    const reference=student.references?.find(ref=>ref.materialId===args.materialId && ref.scope==='file' && ref.courseId==='advisor');
    const file=store.findUploadedOriginal(args.materialId);
    if(!file || !move && file.directory || (file.locationCourseId && file.locationCourseId!==target.id) ||
        file.sha256!==(upload??reference)?.sha256)
      throw Error('只能交接学生在这条消息提供或明确引用的一件班主任原件。');
    return {target,file,student};
  }
  const tool = (name,description,parameters,execute) => ({name,description,parameters,execute:async (args,execution)=>{
    signal?.throwIfAborted();execution?.signal?.throwIfAborted();
    if (run.delegation && name === 'course_progress' && args.markdown !== undefined) throw Error('征询时只能读取课程进度。');
    return execute(args,execution);
  }});
  const write = async (args,apply,verifyReceipt) => {
    const board = store.getBoard(teacher.id);
    for(const page of board.pages){
      if([...(page.ink??[]),...(page.notes??[])].some(mark=>mark.author!=='teacher'))page.teacherAppendOnly=true;
    }
    const op = `${run.requestId || run.id}:${digest(args)}:${apply.name}`;
    const targetedEdit=args.labelEdits!==undefined;
    const keepReceipt=targetedEdit || apply.name==='content' || Boolean(verifyReceipt);
    const previous=keepReceipt && store.getBoardEdit(teacher.id,op);
    if(previous){
      verifyReceipt?.(board,previous);
      return {ok:true,...previous,replayed:true,currentVersion:board.version};
    }
    const page = board.pages.find(p=>p.id===(args.pageId || board.currentPageId));
    if (args.pageId && !page) throw Error('找不到指定的板书页，请用 board_read 核对当前页。');
    if (!page) throw new Error('请先新建黑板页。');
    const receipt=await apply(board,page,op);
    signal?.throwIfAborted();
    if(receipt?.replayed)return {ok:true,version:board.version,...receipt};
    const widgetTarget=receipt?.blockId && receipt?.kind ? {pageId:page.id,blockId:receipt.blockId} : undefined;
    const writtenIds=receipt?.writtenBlockIds ?? (receipt?.statementBlockId ? [receipt.statementBlockId,receipt.stepBlockId,receipt.workBlockId].filter(Boolean)
      : receipt?.blockId && (receipt.kind || args.markdown!==undefined || args.html!==undefined) ? [receipt.blockId] : []);
    const writtenBlocks=writtenIds.map(blockId=>({blockId,pageId:receipt.pageId||page.id}));
    const editReceipt=keepReceipt?{pageId:page.id,...receipt}:undefined;
    const saved = await store.saveBoard(teacher.id,board,{expectedVersion:board.version,operationId:op,runId:run.id,
      widgetTarget,savedSolution:Boolean(receipt?.workBlockId),editReceipt,writtenBlocks,sourceRecordId:args.sourceRecordId,signal});
    verifyReceipt?.(saved,receipt);
    emit?.({type:'board',teacherId:teacher.id,runId:run.id,version:saved.version});
    const order=receipt?.ordered ? saved.pages.find(item=>item.id===page.id)?.blocks.map(b=>b.id) : undefined;
    return {ok:true,version:saved.version,pageId:page.id,...receipt,...(order?{blockOrder:order}:{})};
  };
  return [
    ...(course && teacher.role==='tutor' && !run.delegation && !run.continuation ? [
      tool('list_video_classrooms','列出本课程已发布的视频课堂及可打开的地址。要更新现有视频时，先读取其编号。只查看本课已发布内容。未找到时先核对当前课程与视频标题。',obj({}),async()=>store.videoClassrooms.list(course.id).map(video=>({
        classroomId:video.classroomId,title:video.title,teacherId:video.teacherId,version:video.version,
        url:'/#video/'+encodeURIComponent(course.id)+'/'+encodeURIComponent(video.classroomId),
      }))),
      tool('propose_video_classroom','学生希望看视频时，从当前私聊提出视频课堂计划。返回后向学生解释计划并请其点击确认。确认前不会准备视频。普通答题、板书或练习继续使用当前对话。省略课堂编号会准备一份独立视频。先核对当前目标与原件，修订前查询现有视频。计划被拒绝时按回执改正，重新取得同意。', {
        ...obj({title:str('视频短标题'),goal:str('本段清晰的教学目标'),outline:array(str('按教案和实际需要安排的场景顺序')),
          sceneKinds:{...array({type:'string',enum:classroomSceneTypes}),minItems:1,maxItems:4,
            description:'需要的场景种类，省略时为 slide'},
          sceneMix:{...array({type:'string',enum:classroomSceneTypes}),minItems:1,
            description:'仅在需要明确安排每个场景时填写，数量由教案决定'},
          classroomId:str('仅在修改当前老师已发布的视频时提供原编号'),
          sources:array(obj({materialId:str('本课资料 ID'),page:{type:'integer',minimum:1},offset:{type:'integer',minimum:0},
            quote:str('可选的准确原文片段')}))}),required:['title','goal','outline'],
      },async(args,execution)=>store.videoClassrooms.propose(run,args,execution?.signal??signal,await classroomTarget?.())),
    ] : []),
    ...(!run.delegation && teacher.role!=='group' ? [tool('deliver_file','将已经生成的实际文件交给学生。传工作目录相对路径或本机绝对路径。Mentory 保存交付副本，学生可从本次聊天及资料库打开。支持 CSV、Python 源码、JSON、文档和图片。交付前检查路径和实际内容；仍在制作或只需查阅时先不交付。失败时核对回执里的文件位置并修正。',
      {...obj({path:str('已有文件的路径'),description:str('简短说明文件内容或如何使用')}),required:['path']},async (args,execution)=>{
        const result=await deliverMaterial(store,{teacher,filename:args.path,description:args.description,signal:execution?.signal??signal});
        const receipt=materialReceipt(result);
        await store.mutate(draft=>{
          const current=draft.runs[run.id];
          if(!current || current.status!=='running')throw Error('这次对话已结束。');
          const deliveries=current.deliveries??=[];
          if(!deliveries.some(file=>file.id===result.id))deliveries.push({...receipt,mime:result.mime,size:result.size});
        });
        return {...receipt,size:result.size,sha256:result.sha256};
      })] : []),
    ...(teacher.id==='advisor'&&consultTeacher?[tool('consult_teacher','将具体问题交给本课老师。学生点名时先查 course_teachers 取得其身份编号。省略 teacherId 会交给本课第一位老师。该老师根据转达的问题、课程资料和已记录的进度答复。仅在需要对方的实际判断时发送，先核对课程和问题范围。失败时依回执重查对象；用原答复转述。',obj({courseId:str('目标课程编号'),teacherId:str('被点名的老师编号，可省略'),question:str('自包含的具体委派问题，只转达本次所需内容')}),async args=>consultTeacher(args))]:[]),
    ...(forwardRequest && !run.delegation ? [tool('forward_student_request',
      '学生明确要求跨老师转达时使用。quote 取自本次学生原话，只摘需要转达的部分。全科约定、本课约定或改期交给班主任处理并读取回执。一次性通知指定老师用 message，传老师编号或称呼，重名时补充课程。单纯引用、当堂要求及仅对本人的偏好留在当前对话。发送前核对原话和对象；未送达时根据回执修正收件人或说明未送达。',
      {...obj({kind:{type:'string',enum:teacher.id==='advisor'?['message']:['global_agreement','course_agreement','plan','message']},quote:str('要传达的原话片段'),sourceMessageId:str('学生明确指向此前消息时使用。私教之间分享此前的原答需由学生在原消息上选择接手老师并确认。'),recipient:str('收件老师编号或名字，班主任可用 advisor'),courseName:str('收件人所在课程名称，若学生只指定课程则送到该课的课程老师')}),required:['kind','quote']},forwardRequest)] : []),
    ...(teacher.id==='advisor'?[tool('course_groups','查找某课已有群聊。学生要建群时，通过 create 指定真实的本课成员编号。学生明确要求给群发消息或文件时用 post，可单发附件。只选本轮学生发来或明确引用的附件编号。引用群或老师本身只提供上下文。先核对目标群、名册及要发送的内容；失败时按回执核对授权和来源。',obj({
      action:{type:'string',enum:['list','create','post']},courseId:str('课程编号'),groupId:str('发消息的群编号'),name:str('新群的称呼'),teacherIds:array(str('创建时选至少两位本课老师，发言时可点名群内成员')),text:str('学生要求向群发送的可选文字'),attachmentIds:array(str('本轮学生要求发送的附件或整份资料编号')),
    }),async ({action='list',courseId,groupId,name,teacherIds,text,attachmentIds})=>{
      if(action==='list')return {groups:store.getGroups(courseId).map(({id,name,teacherIds,courseId})=>({id,name,courseId,teacherIds}))};
      if(action==='post'){
        directStudentMessage();
        return postGroup({groupId,courseId,text,teacherIds,attachmentIds});
      }
      if(action!=='create')throw Error('未知的群操作。');
      const group=await store.createGroup(courseId,{name,teacherIds,operationId:(run.requestId||run.id)+':'+digest([courseId,name,teacherIds])});
      emit?.({type:'state'});return {id:group.id,name:group.name,courseId:group.courseId,teacherIds:group.teacherIds};
    })]:[]),
    tool('course_teachers','读取课程老师名册，按学生明确要求增设老师或更新指定老师的长期授课指引。写入前先核对名册、稳定编号和现有指引。同名或分工仍不清楚时只问必要一点；回执有冲突时重读再试。个人记忆用 remember。',obj({
      action:{type:'string',enum:['list','add','rename','guidance']},courseId:str('班主任指定课程编号，私教限本课'),
      teacherId:str('改名或读取指引的老师编号；私教只能为本人处理'),
      name:str('学生的称呼，添加时可省略'),
      description:str('新增老师的日常分工，例如一起订正作业'),
      teachingGuidance:str('新增时传学生表达的长期偏好，写成具体做法，可省略。guidance 省略此字段先读，改写再传整段指引，明确清空时传空串'),
      sourceQuote:str('修改既有老师授课指引时，用本轮学生原话中的准确片段，表明谁在今后怎样讲'),
    }),async ({action='list',courseId,teacherId,name,description,teachingGuidance,sourceQuote})=>{
      const id=course?.id??courseId;
      if(!id)throw Error('请先确定课程编号。');
      if(course && courseId && courseId!==course.id)throw Error('这位老师只能管理本课。');
      if(action==='list')return {teachers:store.getCourseTeachers(id).map(({id,name,description})=>({id,name,description}))};
      if(run.delegation)throw Error('请由学生直接提出变更老师的要求。');
      let member;
      if(action==='add' && (teacher.id==='advisor' || teacher.role==='tutor' && course)){
        directStudentMessage();
        const operationId=`${run.requestId||run.id}:add-teacher:${digest([id,name??'',description??''])}`;
        member=await store.addCourseTeacher(id,{name,description,teachingGuidance,operationId,addedBy:teacher.id});
      } else if(action==='rename' && (teacher.id==='advisor'||!teacherId||teacherId===teacher.id)){
        member=await store.renameCourseTeacher(id,teacherId??teacher.id,{name});
      } else if(action==='guidance' && (teacher.id==='advisor' || !teacherId || teacherId===teacher.id)){
        const target=store.getTeacher(teacherId??teacher.id);
        if(target.role!=='tutor'||target.courseId!==id)throw Error('请指定本课的一位老师。');
        if(teachingGuidance===undefined){
          const current=target.teachingGuidance||'';
          guidanceRead.set(target.id,current);
          return {courseId:id,teacherId:target.id,teachingGuidance:current};
        }
        const student=directStudentMessage();
        const quote=typeof sourceQuote==='string'?sourceQuote.trim():'';
        if(!quote || !String(student.text??'').includes(quote))throw Error('请引用本轮学生明确要求长期调整讲法的原话。');
        if(!guidanceRead.has(target.id))throw Error('请先读取该老师的授课指引，再修改需要调整的内容。');
        member=await store.setTeacherGuidance(id,target.id,{teachingGuidance,expected:guidanceRead.get(target.id)});
        guidanceRead.set(member.id,member.teachingGuidance||'');
      } else {throw Error('请在本课操作。老师可改自己的称呼与授课指引，班主任可处理学生指定的老师。');}
      emit?.({type:'state'});
      return {courseId:id,teacher:{id:member.id,name:member.name,description:member.description,
        ...(member.teachingGuidance || action==='guidance' ? {teachingGuidance:member.teachingGuidance||''} : {})}};
    }),
    ...(teacher.id === 'advisor' ? [
      tool('course_directory','查找在学与归档课程，返回原课程、私教编号与课程工作目录。按学生意愿归档或恢复。成功回执已完整保存这一决定。学习安排自动保留，只有学生还提出单独的排期变更时才写 update_plan。改动前先从当前名册确认课程身份；名称含糊先检索，仍无法区分才问。失败时重读当前状态再试。',obj({
        action:{type:'string',enum:['find','archive','restore'],description:'默认 find'},
        query:str('查询时按课程名或编号的一部分匹配'),
        scope:{type:'string',enum:['all','active','archived'],description:'查询范围，默认 all'},
        offset:{type:'integer',minimum:0,description:'查询下一页时使用上次返回的 nextOffset'},
        courseId:str('归档或恢复时必填的准确课程编号'),
      }),async ({action='find',query='',scope='all',offset=0,courseId})=>{
        if(action==='archive'||action==='restore'){
          if(!courseId)throw Error('请先查找要处理的那门课。');
          const {archived,replayed}=await store.setCourseArchived(courseId,action==='archive',
            {operationId:run.requestId||store.turnOrigin(run.id)});
          emit?.({type:'state'});
          return {courseId,archived,...(replayed && {replayed:true})};
        }
        if(action!=='find'||!['all','active','archived'].includes(scope)||!Number.isSafeInteger(offset)||offset<0)throw Error('请核对课程查询方式。');
        const term=query.trim().toLowerCase();
        const matches=store.getCourseDirectory().filter(c=>
          (scope==='all'||c.archived===(scope==='archived'))&&
          (c.name.toLowerCase().includes(term)||c.id.toLowerCase().includes(term)));
        const courses=matches.slice(offset,offset+30).map(entry=>({...entry,workDir:store.getCourse(entry.id).workDir}));
        const next=offset+courses.length;
        return {courses,total:matches.length,...(next<matches.length?{nextOffset:next}:{})};
      }),
    ] : []),
    tool('board_problem','在黑板保存有出处的题面，可附一块相关内容。需要关联学生本轮分享的原答时，填写其记录编号。写入前核对当前页和题面出处；只查题面时使用读取工具。发生冲突先读当前板书和学生提交。',{
      ...obj({
        title:str('简短的题号或题名，省略时为「课堂练习」'),
        statement:{...str('完整原题，包含条件、数据、各小问和所求。保留原符号及必要题图或出处。'),minLength:1,maxLength:120000},
        step:{...str('可选的题面相关内容，支持 Markdown 与 LaTeX。'),minLength:1,maxLength:8000},
        pageId:str('需要继续已经明确的题页时填写。新题省略，在已有板书时自动另开一页。'),
        sourceRecordId:str('可选，学生本轮分享的原答记录编号'),
      }),required:['statement'],
    },async ({title,statement,step,pageId,sourceRecordId})=>{
      if(typeof statement!=='string' || !statement.trim() || statement.length>120000)throw Error('请提供完整题面，并将不同题目分开书写。');
      if(step!==undefined && (typeof step!=='string' || !step.trim() || step.length>8000))throw Error('当前一步为空或过长，可省略并先上题面。');
      const args = {title:title?.trim(),statement:statement.trim(),step:step?.trim(),pageId,sourceRecordId};
      return write(args,function problem(board,current,op){
        const heading = leadingStatement(current);
        if(heading?.markdown===args.statement){
          const receipt={pageId:current.id,statementBlockId:heading.id};
          if(!args.step)return {...receipt,replayed:true};
          const stepBlockId = heading.id.replace(/-statement$/, '-step');
          const firstStep = current.blocks.find(block=>block.id===stepBlockId);
          if(firstStep?.markdown===args.step)return {...receipt,stepBlockId,replayed:true};
          if(firstStep || !heading.id.startsWith(problemStatementPrefix) || current.blocks.some(block=>block.boardRole==='work')){
            throw Error('原题页已经有教学内容。请读取这一页，再用 board_write 在原处续写或订正。');
          }
          current.blocks.push({id:stepBlockId,type:'markdown',placedBy:'teacher',boardRole:'step',markdown:args.step});
          board.currentPageId=current.id;
          return {...receipt,stepBlockId,writtenBlockIds:[stepBlockId]};
        }
        if(heading && pageId)throw Error('这页已有不同题面。请核对原题；新题请另开一页。');
        const key = problemStatementPrefix+digest(op);
        const page = newProblemPage(board,current,args,key);
        const statementBlockId=key+'-statement';
        const start=page.teacherAppendOnly?page.blocks.length:0;
        page.blocks.splice(start,0,{id:statementBlockId,type:'markdown',placedBy:'teacher',boardRole:'statement',markdown:args.statement});
        board.currentPageId=page.id;
        if(!args.step)return {pageId:page.id,statementBlockId};
        const stepBlockId=key+'-step';
        page.blocks.splice(start+1,0,{id:stepBlockId,type:'markdown',placedBy:'teacher',boardRole:'step',markdown:args.step});
        return {pageId:page.id,statementBlockId,stepBlockId};
      },verifyProblemReceipt);
    }),
    tool('board_solve','在一页写入题面和作答。lines 接受 LaTeX 行，work 接受 Markdown，包括成文、代码和表格。可指定已有题页。写入前先核对题页、资料出处与笔迹；只读时用 board_read。不能改原块时保留原件，按回执续写新块。',{
      ...obj({
        title:str('简短的题号或题名，省略时为「课堂练习」'),
        statement:{...str('原题，包括条件、数据、各小问与所求。'),minLength:1,maxLength:120000},
        lines:{...array(str('一条 LaTeX 算式或对齐的变形')),minItems:1,description:'与 work 二选一。'},
        work:{...str('Markdown 作答，与 lines 二选一。'),minLength:1,maxLength:120000},
        pageId:str('在 board_problem 的原题页完成解答，或将全题放在指定页时填写。保留原笔迹与内容。'),
      }),required:['statement'],
    },async ({title,statement,work,lines,pageId})=>{
      const answer = writtenSolution(work,lines);
      for(const value of [statement,answer]){
        if(typeof value!=='string'||!value.trim())throw Error('请同时提供完整题面与书面作答。');
        if(value.length>120000)throw Error('题面或书面作答过长，请按独立题目分开书写。');
      }
      const args = {title:title?.trim(), statement:statement.trim(), work:answer.trim(), pageId};
      const result = await write(args,function solve(board,current,op){
        const key = 'problem-'+digest(op);
        const statementBlockId = key+'-statement';
        const workBlockId = key+'-work';
        const previous = board.pages.find(p=>p.blocks.some(b=>b.id===statementBlockId || b.id===workBlockId));
        if(previous) return {pageId:previous.id,statementBlockId,workBlockId};
        const heading = leadingStatement(current);
        const workBlock={id:workBlockId,type:'markdown',placedBy:'teacher',boardRole:'work',markdown:args.work};
        if(heading?.id.startsWith(problemStatementPrefix)){
          if(pageId && heading.markdown!==args.statement)throw Error('提交的题干与原题页不同。请用 board_read 读取原题，新题请另开一页。');
          if(heading.markdown===args.statement){
            const written = current.blocks.find(block=>block.boardRole==='work');
            if(!written){
              current.blocks.push(workBlock);
              board.currentPageId=current.id;
              return {pageId:current.id,statementBlockId:heading.id,workBlockId,writtenBlockIds:[workBlockId]};
            }
            if(pageId)throw Error('原题页已有整份解答。请用 board_read 读取原作答，再用 board_write 续写或订正。');
          }
        }
        const page = newProblemPage(board,current,args,key);
        page.blocks.splice(page.teacherAppendOnly?page.blocks.length:0,0,
          {id:statementBlockId,type:'markdown',placedBy:'teacher',boardRole:'statement',markdown:args.statement},
          workBlock,
        );
        board.currentPageId=page.id;
        return {pageId:page.id,statementBlockId,workBlockId};
      },verifyProblemReceipt);
      return result;
    }),
    tool('board_read','读取本间课堂板书。一般读取默认取当前板。读教具控件与读数时用 view=state 和 blockId，默认取学生发送时冻结的状态；显式 source=live 仅取工具调用时服务器上最近保存且已经发布的状态。指定学生原消息 messageId 读那次提交；source=history 列出最近提交。较长的页面和块按 nextOffset 续读。先用页目录定位目标；找不到块时按续查位置读，指向不清再问。此工具不改板书。',obj({
      source:{type:'string',enum:['live','submission','history']},messageId:str('本间课堂某次学生原消息 ID'),
      beforeMessageId:str('继续查询提交目录时传返回的 nextBeforeMessageId'),
      pageId:str('目标板书页 ID'),blockId:str('目标内容块 ID，省略 pageId 时取选中板书当时显示的页'),
      focusMarkId:str('手写内容或图形需要看清时，填写原提交中的标记 ID，可按 pageId 取原视口以外的局部放大图。'),
      view:{type:'string',enum:['pages','blocks','marks','labels','state','targets'],description:'读页目录、块目录或标记。labels 配合 pageId、blockId 获取可修订的原卡文字。state 配合 blockId 读当时的教具状态。targets 配合 focusMarkId 续读冻结标记的落点。'},
      offset:{type:'integer',minimum:0,description:'续读上一批的 nextOffset，包括指定 blockId 的大块 JSON 原文。'},
      inkOffset:{type:'integer',minimum:0,description:'某页笔迹较多时，按该页返回的 nextInkOffset 继续读'},
    }),args=>readTeachingBoard({store,teacher,run,renderSubmittedRegion},args)),
    tool('board_write','写入 Markdown 或 HTML。按 blockId 可替换未冻结页的原块。学生圈画或批注后的页只能在末尾追加新块，需要订正时请写一块新内容。写入前用 board_read 核对目标页和块；只问内容时直接读取。遇到并发更新先重读原块。',obj({
      markdown:str('板书 Markdown，可含 LaTeX'),html:str('板书 HTML，和 markdown 任选其一'),title:str('页标题，可选'),
      blockId:str('目标块编号，省略则新增'),beforeBlockId:str('未冻结页的目标位置。空串移至页末。'),pageId:str('目标页编号，可选')
    }),args=>write(args,function content(board,page,op){
      const id=args.blockId || `block-${digest(op)}`;
      const index=page.blocks.findIndex(block=>block.id===id);
      const moving=typeof args.beforeBlockId==='string';
      const original=page.blocks[index];
      if(original?.placedBy==='student')throw Error('学生作品由学生编辑。');
      if(moving && args.beforeBlockId && !page.blocks.some(block=>block.id===args.beforeBlockId))
        throw Error('请用 board_read 核对同页的目标块。');
      if(args.markdown || args.html){
        const field=args.markdown?'markdown':'html';
        const incoming=String(args[field]);
        if(incoming.length>120000)throw Error('该板书块过长，请分块书写。');
        const block={id,type:field,placedBy:original?.placedBy??'teacher',[field]:incoming,
          ...(original?.boardRole && {boardRole:original.boardRole})};
        if(index<0)page.blocks.push(block);
        else page.blocks[index]=block;
      }else if(!moving || !original)throw Error('请提供板书内容，或按已有 blockId 调整顺序。');
      if(moving && args.beforeBlockId!==id){
        const heading=page.blocks[0]?.boardRole==='statement' ? page.blocks[0] : null;
        if(id===heading?.id)throw Error('完整题干固定在本页开头。可以修订题干，或在题干下面调整解题步骤。');
        const [block]=page.blocks.splice(page.blocks.findIndex(item=>item.id===id),1);
        const target=args.beforeBlockId?page.blocks.findIndex(item=>item.id===args.beforeBlockId):page.blocks.length;
        page.blocks.splice(heading ? Math.max(1,target) : target,0,block);
      }
      if(args.title)page.title=args.title;
      return {blockId:id,...(moving?{ordered:true}:{})};
    })),
    tool('board_new_page','为草稿、讨论或新主题创建空白页，保留原页。先读页目录避免重复创建；已有页面能接续时沿用。失败后重查当前页。',obj({title:str('新页题目'),html:str('可选起始板书')}),args=>write(args,async function newPage(board,page,op){
      const id=`page-${digest(op)}`;
      if(!board.pages.some(p=>p.id===id))board.pages.push({id,title:args.title||'新的题目',width:1000,height:720,blocks:args.html?[{id:`${id}-start`,type:'html',html:args.html}]:[],ink:[],notes:[]});
      board.currentPageId=id;
      return {pageId:id,...(args.html?{writtenBlockIds:[id+'-start']}: {})};
    })),
    tool('board_erase','局部删除教学块 blockId；clearPage=true 清除该页教学内容。学生的笔迹、便签和作品块由学生管理，历史消息快照保留。仅在学生要求删除时使用，先读该页核对范围。受保护的内容保留；回执拒绝时说明原因。',obj({blockId:str('待删除的教学块'),pageId:str('页id'),clearPage:{type:'boolean'}}),args=>write(args,async function erase(board,page){
      const remove=block=>block.placedBy!=='student' && (args.clearPage || block.id===args.blockId);
      const removedBlockIds=page.blocks.filter(remove).map(block=>block.id);
      if(!removedBlockIds.length)return {removedBlockIds,replayed:true};
      page.blocks=page.blocks.filter(block=>!remove(block));
      return {removedBlockIds};
    })),
    tool('widget_capabilities','按学习问题发现黑板教具。省略 kind 列出用途，指定 kind 获取本地库、创作约定和结构示例。需要创作时先确认要展示的概念；本工具只读取能力。找不到指定种类时先读目录再选。',obj({kind:{type:'string',enum:['plot','jsxgraph','relations','steps','html']},example:str('可选，读取该类教具列出的完整示例编号')}),async args=>widgetCapabilities(args.kind,args.example)),
    tool('board_widget','在黑板创作、预览和修订教具。预览记录实际控件操作及可见反馈。board_read 可读原卡的稳定页、块和字段编号；局部文字修改用 labelEdits。写前核对页、控件和能力；只查读数时使用 board_read。预览失败按回执修订并重试，勿声称已验证。',obj({
      draftId:str('使用本轮助手草稿的编号，沿用原题页'),
      kind:{type:'string',enum:['plot','jsxgraph','relations','steps','html']},
      labelEdits:{type:'array',minItems:1,description:'仅改原卡文字。field 是 editableLabels 中的字段编号，to 是新值。',items:{
        ...obj({field:{type:'string',enum:['title','instruction','xLabel','yLabel']},to:str('新完整文字')}),required:['field','to']}},
      scene:str('jsxgraph：用 board.create、remember、readout 编写的同步 JS 函数体'),
      boundingBox:array({type:'number',description:'jsxgraph [左,上,右,下]'}),axes:{type:'boolean'},equalUnits:{type:'boolean',description:'默认两轴同尺度；时间与价格等不同单位可设为 false'},
      formula:str('图下可选的不带分隔符的模型 LaTeX 公式'),xLabel:str('横轴变量与单位'),yLabel:str('纵轴变量与单位'),
      instruction:str('jsxgraph 的操作与观察说明'),resetState:{type:'boolean',description:'明确要求恢复默认值时使用'},
      title:str('教具标题'), expression:str('plot：y 的表达式，如 a*sqrt(x)，支持标准算术、幂、常用单变量函数'),
      xRange:array({type:'number',description:'x 的绘图范围 [下限,上限]'}), yRange:array({type:'number',description:'y 的绘图范围 [下限,上限]'}),
      aRange:array({type:'number',description:'参数 a 的范围 [下限,上限]'}),aValue:{type:'number',description:'参数 a 的初值'},
      nodes:array(obj({label:str('唯一的概念名称'),detail:str('定义或本题中该步骤的作用')})),
      links:array(obj({from:str('起点概念名称'),to:str('终点概念名称'),label:str('关系或转移条件')})),
      html:str('自定义 HTML：借助原生控件、SVG、宿主 KaTeX、主题变量，无网络或时钟依赖'),steps:array(str('一条公式或推导')),
      ...boardWidgetTargetParameters,
    }),input=>{
      const args=resolveHelperWidget(input,{store,teacher,run});
      return write(args,async function widget(board,page,op){
        const id=args.blockId||`widget-${digest(op)}`;
        const index=page.blocks.findIndex(b=>b.id===id);
        const previous=index>=0?page.blocks[index]:null;
        const editing=args.labelEdits!==undefined;
        if(editing && (!args.pageId || !args.blockId || Object.keys(args).some(key=>!['pageId','blockId','kind','labelEdits'].includes(key)) ||
          (args.kind!==undefined && args.kind!==previous?.widget?.kind)))
          throw Error('局部订正需要 pageId、blockId 和 labelEdits；修改构图程序时另行提交完整教具。');
        const block=editing?reviseWidgetLabels(previous,args.labelEdits):{id,type:'widget',placedBy:'teacher',title:args.title||'互动教具',widget:teachingWidget(args)};
        const widget=block.widget;
        if(!editing && !args.resetState && previous?.widget?.kind===widget.kind){
          widget.state={...previous.widget.state};
          // Preserve the student's controls. A new scene must produce its own readings.
          if(previous.widget.html!==widget.html || widget.kind==='steps')delete widget.state.observation;
        }
        const canPreview=verifyWidget && (editing || ['jsxgraph','html'].includes(widget.kind));
        if(editing && !canPreview)throw Error('暂时无法预览修订后的教具，原卡已保留。');
        const preview=canPreview ? await verifyWidget(widget,signal) : undefined;
        if(preview?.captions?.length)widget.previewCaptions=preview.captions;
        if(index<0)page.blocks.push(block);else page.blocks[index]=block;
        return {blockId:id,kind:widget.kind,...(preview?{preview}:{}),
          next:preview?'核对预览实测的控件与可见反馈。只说明实际验证的内容；学生操作后的状态从本次提交板书读取。':'卡已保存。讲到读数时先明确来源与当前条件。'};
      });
    }),
    tool('board_image','把本课程已有图片放到黑板，与原图对应地批注。仅可用资料库 /files/ URL。先读课程目录校验原图与目标页；只查看原图时直接读取资料。链接找不到时重新定位原件。',obj({url:str('已有图片的/files/路径'),title:str('标题'),blockId:str('图片块id')}),args=>write(args,async function image(board,page,op){
      if(!String(args.url).startsWith('/files/'))throw new Error('只支持课程资料库图片。');
      const block={id:args.blockId||`image-${digest(op)}`,type:'image',placedBy:'teacher',url:args.url,title:args.title||'课程图片'};
      const index=page.blocks.findIndex(item=>item.id===block.id);
      if(index<0)page.blocks.push(block);
      else if(page.blocks[index].type!=='image')throw Error('这个编号已有其他类型的板书，请给图片另一个编号。');
      else page.blocks[index]=block;
      return {blockId:block.id,writtenBlockIds:[block.id]};
    })),
    tool('read_agreement','读取学习约定全文。班主任可读取全局或指定课程，课程老师读取本课。写入前先读取。先核对全局或本课的范围。找不到课程时重查课程名册，读取不改变任何约定。',obj({scope:{type:'string',enum:['global','course']},courseId:str('班主任指定课程；课程老师省略')}),async (args,execution)=>{
      const forwarded = run.delegation?.kind === 'advisor-request';
      const delegatedCourse = run.delegation?.courseId;
      if (forwarded && (args.scope && args.scope !== (delegatedCourse ? 'course' : 'global') || args.courseId && args.courseId !== delegatedCourse))
        throw Error('这份约定超出学生转达的范围。');
      let document;
      if (forwarded) document=store.readAgreementFile(delegatedCourse ? 'course' : 'global', delegatedCourse);
      else if (teacher.id === 'advisor') document=store.readAgreementFile(args.scope || (args.courseId ? 'course' : 'global'), args.courseId);
      else {
        if (!course || teacher.courseId !== course.id || args.scope && args.scope !== 'course' || args.courseId && args.courseId !== course.id)
          throw Error('课程老师只能读取本课约定。');
        document=store.readAgreementFile('course',course.id);
      }
      const {hash,...visible}=document;
      observations(execution?.session??run).set('agreement:'+(visible.courseId??'global'),hash);
      return visible;
    }),
    ...(teacher.id === 'advisor' ? ['global','course'].map(agreementScope => {
      const courseWrite = agreementScope === 'course';
      return tool('write_' + agreementScope + '_agreement', '按学生已确认的长期要求改写' + (courseWrite ? '本课' : '全局') + '学习约定，影响该范围的现有约定及后续对话。先用 read_agreement 读取全文，保留必需标题和仍适用的内容。临时请求留在当次；发生冲突时重读全文，只合并学生已经同意的变更。', {
        ...obj({...(courseWrite && {courseId:str('目标课程编号')}),
          markdown:str('完整 Markdown 约定'),sourceQuote:str('学生本轮原话中的准确片段')}),
        required:[...(courseWrite ? ['courseId'] : []),'markdown','sourceQuote']
      }, async (args,execution) => {
        const forwarded = run.delegation?.kind === 'advisor-request';
        const message = forwarded ? store.getMessage(teacher.id,run.userMessageId) : directStudentMessage();
        const quote = typeof args.sourceQuote === 'string' ? args.sourceQuote.trim() : '';
        if (!quote || !message?.text?.includes(quote) || forwarded && (message.role !== 'system' || message.source?.kind !== 'delegation'))
          throw Error('请引用学生对这项长期约定的准确原话。');
        if (courseWrite && !args.courseId || forwarded && (courseWrite
          ? args.courseId !== run.delegation.courseId : run.delegation.purpose !== 'global_agreement'))
          throw Error('这份约定超出学生转达的范围。');
        const observed=observations(execution?.session??run);
        const key='agreement:'+(courseWrite?args.courseId:'global');
        if(!observed.has(key))throw Error('请先用 read_agreement 读取这份学习约定，再按学生原话修改。');
        let saved;
        try {
          saved=await store.saveAgreementFile({scope:agreementScope,courseId:courseWrite ? args.courseId : undefined,
            markdown:args.markdown,expectedHash:observed.get(key)}, {advisorRequestId:forwarded ? run.id : undefined});
        }catch(error){
          if(error.code==='AGREEMENT_CONFLICT')throw Object.assign(Error('这份学习约定已更新。请用 read_agreement 重新读取，再合并学生这次的要求。'),{status:409,code:error.code});
          throw error;
        }
        const {hash,...visible}=saved;
        observed.set(key,hash);
        return visible;
      });
    }) : []),
    tool('course_progress','查看本课下次从哪里继续。只有明确约定了新起点时才保存，已有内容先读取再合并。只商量起点时给建议。回执指出进度更新时重读，只合并学生确认的新起点。',obj({courseId:str('班主任指定课程；私教省略'),markdown:str('已约定的下次起点，不传则读取')}),async(args,execution)=>{
      const target=store.getCourse(course?.id||args.courseId);
      const observed=observations(execution?.session??run);
      const key='progress:'+target.id;
      const result=args.markdown===undefined
        ? store.readTeachingProgress(target.id,teacher.id)
        : await store.updateCourseProgress({courseId:target.id,markdown:args.markdown},{teacherId:teacher.id,observed:observed.get(key)});
      observed.set(key,result.version);
      return {markdown:result.progress?.markdown??''};
    }),
    tool('record_learning','记录有依据的学生作答、已确认的订正和约定的待续处。默认引用本轮学生消息；补录最近原答时指定 messageId，只补历史。空参数读取本轮已有记录；普通重试返回原回执。用 correct 订正本轮已读记录，提供修正后的内容。来源用真实 fileId 和物理页码。写入前核对实际原答、板书与材料；不从未验证的内容下结论。原答无法核对时保留出处，按回执修正。',obj({correct:{type:'boolean',description:'订正本轮已经读取的待发布记录'},messageId:str('补录时使用最近课堂原话中的原消息 ID'),summary:str('实际进展'),attempt:str('从本条学生发言或学生文字便签逐字摘录其作答。圈画一行仅表明关注此处。图中已有的内容和老师演算须注明来源'),
      hints:array(str('给过的提示')),unresolved:str('尚未解决'),nextStep:str('下次继续'),sources:array({type:'object',properties:{fileId:str('实际资料id'),page:{type:'integer',minimum:1}},additionalProperties:false})}),async (args,execution)=>{
      if(!course)throw new Error('请选择一门课程记录。');
      const {correct,messageId:requestedMessageId,summary,attempt,hints,unresolved,nextStep}=args;
      const entry={summary,attempt,hints,unresolved,nextStep};
      const messageId = requestedMessageId || run.userMessageId;
      const message = store.getMessage(teacher.id,messageId);
      if (message?.role !== 'user' || message.source?.kind === 'delegation') throw new Error('学习记录需要本课学生实际发送的原消息。');
      const historical = messageId !== run.userMessageId;
      const originRunId=store.turnOrigin(run.id);
      const existing = store.getTurnRecords(teacher.id,run.id).find(record=>record.messageId===messageId)
        || store.getLearningRecords(course.id).find(record=>record.messageId===messageId && (record.teacherId??course.teacherId)===teacher.id);
      if (!correct && existing) {
        const revision=existing.revision??learningRevision(existing);
        learningRead.set(existing.id,revision);
        return {...existing,revision};
      }
      if (correct && (historical || !originRunId || learningOrigin(existing) !== originRunId))
        throw new Error('只能订正本轮同一条学生原答的学习记录。');
      const correctsRevision=correct?learningRead.get(existing?.id):undefined;
      if (correct && !correctsRevision)throw Error('请先用 record_learning 读取本轮记录，再提交订正。');
      if (historical && !store.getRecentClassroomExchanges(course.id,teacher.id).some(turn=>turn.messageId===messageId)) throw new Error('请选择在这间课堂完成的学生原消息。');
      if (![args.summary,args.attempt,args.unresolved,args.nextStep].some(value=>typeof value==='string' && value.trim())) throw new Error('请说明原答、实际进展、未解决问题或已经商定的下一步。');
      const files=store.getCourse(course.id).materials||[];
      const explicit = (args.sources || []).map(source => {
        const citedReference=message.references?.find(ref=>ref.materialId===source.fileId);
        const file = files.find(f => f.id === source.fileId) || (citedReference && {...citedReference,id:citedReference.materialId});
        if (!file) throw new Error('学习记录来源不在本课资料索引中，请先读取真实资料。');
        if (source.page != null && (!Number.isSafeInteger(source.page) || source.page < 1 || file.pages && source.page > file.pages)) throw new Error('引用页码超出资料范围。');
        const seen = [...consultedMaterials.values(), ...searchExcerpts.values(), ...(message.references || [])];
        if (!seen.some(ref => ref.materialId === file.id && (source.page == null || source.page === ref.page))) throw new Error('引用前请检索或读取这份资料的相应原页。');
        return {materialId:file.id,name:file.name,url:file.url,...(source.page?{page:source.page}:{})};
      });
      const cited = explicit.length ? explicit : historical ? [] : [...consultedMaterials.values()];
      for (const {materialId,name,url,page,offset,region,quoteStart,quote} of message.references || []) {
        const samePlace=source=>source.materialId===materialId && source.page===page && source.offset===offset;
        if(region || quote){
          const index=cited.findIndex(source=>samePlace(source) && !source.quote && !source.region);
          if(index>=0)cited.splice(index,1);
        }
        if(!cited.some(source=>samePlace(source) && (source.quote||'')===(quote||'') && source.quoteStart===quoteStart && JSON.stringify(source.region)===JSON.stringify(region)))
          cited.push({materialId,name,url,page,offset,...(region?{region}:{}),...(quote?{quote}:{}),...(quoteStart!=null?{quoteStart}:{})});
      }
      const submission = message.submission || (!historical && run.submission);
      const rawMessage=String(message.text??'').trim();
      const priorNotes=store.previousNoteIds?.(teacher.id,messageId);
      const questionNotes=(submission?.board?.pages??[]).flatMap(p=>p.notes??[])
        .filter(note=>note.author==='student' && !priorNotes?.has(note.id)).map(note=>String(note.text??''));
      const excerpt=String(entry.attempt??'').trim();
      const actualAttempt=excerpt && [rawMessage,...questionNotes].some(text=>text.includes(excerpt))
        ? excerpt : '';
      const saved=await store.addLearningRecord(course.id,{...entry,attempt:actualAttempt,...(!historical && originRunId?{originRunId}:{}),sources:cited,id:`record-${digest([teacher.id,messageId])}`,teacherId:teacher.id,messageId,...(historical ? {createdAt:message.createdAt} : {}),boardVersion:submission?.board?.version ?? (!historical ? store.getBoard(teacher.id).version : undefined),submissionId:submission?.id || (!historical ? run.submissionId : undefined),submissionUrl:submission?.imageUrl},{correctsRevision,signal});
      const revision=saved.revision??learningRevision(saved);
      learningRead.set(saved.id,revision);
      return {...saved,revision,...(excerpt && !actualAttempt
        ? {attemptOmitted:'该描述无法在学生本轮发言或新写的文字便签中逐字核对，保留原消息引用。'} : {})};
    }),
    ...(teacher.id==='advisor'?[Object.assign(tool('update_plan','无参数读取正式学习安排。老师拟的安排先在聊天中用普通文字说明，问学生是否希望保存。只有学生明确要求保存或在对话里同意后才调用写入。改之前先读，按原编号提交已同意的新增、改期、移动和移除。学生拒绝或仍在考虑时不写。日期尚未商定就留空，模糊时间沿用原话。遇到冲突先重读，再按已同意的范围提交。',planParameters,async patch=>{
      const fields=Object.keys(patch);
      const unknown=fields.find(field=>!Object.hasOwn(planParameters.properties,field));
      if(unknown)throw Object.assign(Error('无法识别学习安排参数「'+unknown+'」。请按当前工具说明提交。'),{status:400});
      if(!fields.length){
        const plan=readPlan();planVersion=plan.updatedAt;return plan;
      }
      if(run.userMessageId && !run.delegation)directStudentMessage();
      const items=patch.items;
      if(Array.isArray(items)){
        checkPlanItemFields(items,readPlan());
        if(items.some(item=>Object.hasOwn(item,'learningBasis')))throw Error('安排依据由学生实际选择的学习记录关联。');
      }
      const operationId=run.requestId || run.id;
      const {plan,changed,changedItemIds}=await store.updatePlan({...patch,expectedUpdatedAt:planVersion},{
        mergeItems:true,model:true,withReceipt:true,studentMessageId:run.delegation?undefined:run.userMessageId,operationId:operationId && operationId+':'+digest(patch),advisorRequestId:run.delegation?.kind==='advisor-request'?run.id:undefined
      });
      planVersion=plan.updatedAt;return {...plan,changed,changedItemIds,resource:planResource,url:planAddress};
    }),{observePlan(plan){planVersion=plan.updatedAt;}})]:[]),
    tool('create_course','为学生明确要求的课程建课并配置首位老师。先用 course_directory 核对已有课程，重名复用，原交接和老师保留。只把学生已经说过、与本课有关的内容写入新课交接；商量或提及时先给建议。失败时按回执重查相同对象，只在学生指向不清时追问。',obj({name:str('课程名称'),description:str('学生已明确的课程范围'),teacherName:str('学生已给定的首位老师称呼，通常省略'),handoff:str('交接仅记录学生实际给出的相关事实、需求和长期要求，未知内容省略。'),teachingGuidance:str('首位新老师的长期授课指引，仅使用学生已明确希望长期采用的做法。')}),async args=>{
      if(teacher.id!=='advisor')throw new Error('请交给班主任建课。');
      if(run.userMessageId)directStudentMessage();
      const {course,teacher:member,existing} = await store.createCourse(args,{runId:run.id});
      return {course:{id:course.id,name:course.name},teacher:{id:member.id,name:member.name},
        existing:!!existing,...(args.teachingGuidance?.trim() ? {teachingGuidanceSaved:!existing && Boolean(member.teachingGuidance)} : {})};
    }),
    tool('course_workspace','学生明确要求解包、转换或制作新文件时，交接原消息的一件原件，使用回执提供的课内资料目录和文件工具。原样归课用 route_material。',{
      ...obj({courseId:str('学生选定的课程编号'),materialId:str('本轮附件或明确引用的班主任文件编号')}),
      required:['courseId','materialId'],
    },async (args,execution)=>{
      const {target,file,student}=studentMaterial(args);
      return execution.openCourseWorkspace(target,file,student.id);
    }),
    tool('route_material','把学生明确要求归课的班主任附件原样移动到指定课程并登记。每件文件使用一次，按文件编号和课程编号定位。原消息仍指向同一份原件。',obj({materialId:str('文件编号'),courseId:str('目标课程编号')}),async (args,execution)=>{
      if(teacher.id!=='advisor')throw new Error('跨课移动由班主任办理。');
      studentMaterial(args,true);
      const result=await store.routeMaterial(args,{signal:execution?.signal??signal});
      return {...materialReceipt(result),path:result.path};
    }),
    tool('scan_course_materials','学生把文件放进本课 originals 后通知老师时，递归登记并更新 Markdown 资料索引。保留已有原件。先查目标课与实际文件树；只查看时读目录。登记有缺项时按回执核对并重试。',obj({courseId:str('班主任指定课程；私教省略')}),async (args,execution)=>{
      const value=await store.scanMaterials({courseId:course?.id||args.courseId},{signal:execution?.signal??signal});
      return {...value,materials:value.materials.map(materialReceipt)};
    }),
    tool('register_course_materials','更新目标课程内实际文件或目录的资料索引。先查课程工作目录，在课内整理好文件再登记；更新已有资料组可提供组编号。只查看时直接读文件。回执统计本次登记、跳过和失败的数量。',obj({
      workPath:str('目标课程内的实际绝对路径；从本课工作目录出发时也可填相对路径'),
      courseId:str('班主任指定目标课程，私教使用本课'),
      collectionId:str('更新已有资料组时提供当前组编号'),
    }),async (args,execution)=>{
      directStudentMessage();
      const result=await registerCourseMaterials(store,teacher,args,{signal:execution?.signal??signal});
      return Object.hasOwn(result,'documents') ? {...result,root:undefined,identity:undefined} : materialReceipt(result);
    }),
    tool('course_material_index','浏览、检索或整理课程资料目录。原件与出处不因移动而改变；移除会进入本课回收站。可用文件工具直接读取或编辑课程根目录的 INDEX.md。目录变动前先浏览目标与去向；只查找时使用 browse。冲突时重读目录，再操作确切对象。',obj({
      courseId:str('班主任指定课程；私教自动使用本课'),
      directory:{...obj({
        action:{type:'string',enum:['browse','trash','mkdir','moveFolder','liftFolder','trashFolder','restoreFolder','moveFile','renameFile','trashFile','restoreFile']},
        path:str('课程内的完整目录路径。liftFolder 将指定目录的内容移到上一级，保留内部层级。浏览根目录使用空串'),
        query:str('browse 时按文件名或路径搜索全课'), offset:{type:'integer',minimum:0},
        id:str('文件编号或回收站编号'), name:str('新的文件名，保留扩展名'),
        to:str('移动文件时为目标目录；移动或重命名目录时为完整新路径。修改整个目录前先浏览。')
      }),required:['action']}
    }),async (args,execution)=>{
      const c=store.getCourse(course?.id||args.courseId);
      const observed=observations(execution?.session??run);
      const {action,path:dir,query,offset,id,name,to}=args.directory ?? {action:'browse'};
      const op={action,path:dir,query,offset,id,name,to};
      const key='directory:'+c.id;
      if(action==='browse'){
        const {path,folders,files,total,more,revision}=await browseDirectory(store,c.id,op);
        observed.set(key,revision);
        return {path,folders,files:files.map(({id,name,path,sourcePaths})=>({id,name,path,paths:sourcePaths})),total,more,nextOffset:more?(offset||0)+folders.length+files.length:null};
      }
      if(action==='trash')return directoryTrash(c,store.getMaterialTrash(c.id)).map(({id,name,folder})=>({id,name,folder:!!folder}));
      if(subtreeActions.has(action)){
        if(!observed.has(key))throw Error('请先用 directory 的 browse 操作核对当前目录，再整理整个文件夹。');
        op.expectedRevision=observed.get(key);
      }
      return directoryAction(store,c.id,op);
    }),
    tool('read_course_material','读取课程索引或指定资料的文本。班主任省略 courseId 可以读取班主任空间的文件。查询目录可不传 fileId，query 按关键词返回正文片段和可核对的物理页码。知道页码时传 fileId 和 page 读 PDF 原页；也可用 offset 读后续正文。可看图的模型点读扫描页时直接收到原页图。需要对照排版、公式或插图时，可用 includeImage 同时查看有文字的原页。先用目录定位原件，正文缺失时按回执换页、续读或请求清楚原件。读取不会登记或移动资料。',obj({courseId:str('班主任可指定课程 ID'),fileId:str('资料 ID，省略则浏览目录'),query:str('要定位的原文关键词'),page:{type:'integer',minimum:1,description:'要读取的 PDF 物理页'},includeImage:{type:'boolean',description:'同时查看这一页的图像'},offset:{type:'integer',minimum:0,description:'有 query 时为下一页命中位置，否则为正文字符位置'},limit:{type:'integer',minimum:1,description:'有 query 时为本页命中文件数量，否则为正文字符数'}}),async (args,execution)=>{
      const id=course?.id||args.courseId||(teacher.id==='advisor'?'advisor':undefined);
      const advisor=id==='advisor'&&teacher.id==='advisor';
      const c=advisor?store.getAdvisorDirectory():store.getCourse(id);
      if(!c)throw new Error('课程不存在。');
      const files=advisor&&args.fileId?store.getAdvisorFiles():c.files||c.materials||[];
      if(args.query?.trim()){
        const page={offset:args.offset??0,limit:Math.min(30,args.limit??10)};
        const result=await readMaterialText(store,{courseId:c.id,materialId:args.fileId,query:args.query.trim(),maxChars:700,page});
        for (const {id,name,url,page,offset} of result.hits)
          searchExcerpts.set([id,page,offset].join('#'),{materialId:id,name,url,page,offset});
        return {...result,hits:result.hits.map(({id,name,url,page,offset,text,truncated,nextOffset})=>
          ({id,name,url,page,offset,text,truncated,nextOffset})),
          note:'每份匹配资料返回第一个命中的片段。用顶层 nextOffset 继续搜索；用 fileId 和片段的 nextOffset 继续读正文。PDF 可按物理页码打开原页。'};
      }
      if(!args.fileId){
        const byId=new Map(files.map(file=>[file.id,file]));
        return directoryEntries(c).map(({id,name,url,folder})=>({id,name,url,hasText:!!byId.get(id).textPath,sections:[folder],source:byId.get(id).locations?.at(-1)?.relative}));
      }
      const file=files.find(f=>f.id===args.fileId);
      if(!file && teacher.role==='group' && args.page===undefined){
        const shared=store.getMessage(teacher.id,run.userMessageId)?.attachments?.find(item=>
          item.id===args.fileId && !item.directUpload && typeof item.text==='string');
        if(shared){
          return {name:shared.name,...readTextWindow(shared.text,args.offset,args.limit)};
        }
      }
      if(!file)throw new Error('未找到此资料。');
      if(args.page!==undefined) {
        if(file.mime!=='application/pdf')throw new Error('物理页码用于 PDF；其他资料可用 query 或 offset 找原文。');
        const data=await readPage(store,{courseId:c.id,id:file.id,page:args.page});
        const hasText=Boolean(data.text.trim());
        let pageImage;
        if(!hasText || args.includeImage){
          pageImage='unavailable';
          if(execution?.deliverPageImage){
            const png=await pdfPageImage(store,{courseId:c.id,id:file.id,page:data.page});
            const delivered=await execution.deliverPageImage({data:await readFile(png),name:file.name+' · 第 '+data.page+' 页.png',
              caption:'从本课程原件《'+file.name+'》读取的 PDF 物理第 '+data.page+' 页。请按原页的题干、单位、符号及图例核对。'});
            if(delivered)pageImage='delivered';
          }
        }
        if(hasText || pageImage==='delivered')consultedMaterials.set(file.id+'#'+args.page,{materialId:file.id,name:file.name,url:file.url,page:args.page});
        return {name:file.name,page:data.page,pages:data.pages,...readTextWindow(data.text,args.offset,args.limit),hasText,...(pageImage?{pageImage}:{}),
          ...(!hasText && pageImage!=='delivered'?{note:'这页没有可提取的文字，本次也没有原页图可读。请向学生取得题面或使用可看图的连接。'}:{})};
      }
      const source=await materialText(file);
      const window=readTextWindow(source,args.offset,args.limit);
      if (window.text.trim()) consultedMaterials.set(file.id,{materialId:file.id,name:file.name,url:file.url});
      return {name:file.name,...window,...(!source && {note:'暂无可抽取文本，请查看原件或提供页面图片。'})};
    }),
    tool('learning_history','读取本课学习记录。私教可用 exchanges 查询本间课堂原话，并按 nextBeforeMessageId 续读。用于核对实际发生的交流和交接，不改写记录。先确认课堂和原消息，再按返回位置续查。找不到出处时如实说明。',obj({
      courseId:str('课程编号'),exchanges:{type:'boolean'},beforeMessageId:str('上一页返回的 nextBeforeMessageId'),
      handoffOffset:{type:'integer',minimum:0,description:'给定时读取交接，按 nextOffset 续读'},
    }),async (args,execution)=>{
      const id=course?.id||args.courseId;
      if(args.handoffOffset!==undefined){
        if(!id || (teacher.id!=='advisor' && id!==teacher.courseId) || !Number.isSafeInteger(args.handoffOffset) || args.handoffOffset<0)
          throw Error('请选择课程和有效的交接位置。');
        const text=store.getHandoff(id,{compact:true,includeAgreements:false});
        const content=text.slice(args.handoffOffset,args.handoffOffset+12000);
        const next=args.handoffOffset+content.length;
        return {content,...(next<text.length && {nextOffset:next})};
      }
      if(args.exchanges || args.beforeMessageId!==undefined){
        if(!course || teacher.role!=='tutor')throw Error('课堂原话只能在该老师的课堂续查。');
        return classroomExchangePage(store.getRecentClassroomExchanges(id,teacher.id),args);
      }
      const records=id=>store.getTeachingRecords ? store.getTeachingRecords(id,teacher.id) : store.getLearningRecords(id);
      return id?{course:store.getCourse(id).name,records:records(id)}
        :{courses:store.getState().courses.map(c=>({id:c.id,name:c.name,records:records(c.id)}))};
    }),
  ].filter(entry=>{
    if(run.delegation?.kind==='advisor-request'){
      if (run.delegation.purpose === 'plan') return entry.name === 'update_plan';
      const allowed = new Set(['read_agreement']);
      if (run.delegation.purpose === 'global_agreement') allowed.add('write_global_agreement');
      if (run.delegation.purpose === 'course_agreement') allowed.add('write_course_agreement');
      return allowed.has(entry.name);
    }
    if(run.delegation)return consultationReads.has(entry.name);
    if(entry.name==='course_workspace')return teacher.id==='advisor';
    return !entry.name.startsWith('board_') || teacher.id!=='advisor' && teacher.role!=='group';
  });
}
