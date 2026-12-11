import {createHash, randomUUID} from 'node:crypto';
import {lstatSync,realpathSync} from 'node:fs';
import {isAbsolute, normalize} from 'node:path';
import {verifyEvidenceFile} from '../submission-evidence.mjs';
import {visibleAssistantText} from './tool-notation.mjs';

const prefix = 'lesson-helper-';
const string = description => ({type:'string',description});
const object = (properties, required) => ({type:'object',properties,required,additionalProperties:false});
const textOutput = {schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]};
const pending = new WeakMap();
const childFiles = new Map();

export function lessonHelperToolAllowed(id,name) {
  if(!id?.startsWith(prefix))return undefined;
  const files=childFiles.get(id);
  return !!files && (name==='todo_write' || files.size>0 && ['read','read_image'].includes(name));
}

export function guardLessonHelper(exec) {
  const files=childFiles.get(exec.agent?.id);
  if(!files || exec.name==='todo_write')return;
  const requested=exec.arguments?.file_path;
  const file=typeof requested==='string' && isAbsolute(requested) && files.get(normalize(requested));
  try{
    if(file && realpathSync(file.path)===file.path && lstatSync(file.path).isFile())return;
  }catch(error){
    if(!['ENOENT','ENOTDIR','ELOOP'].includes(error.code))throw error;
  }
  return '只可读委派中随附且仍可核验的课程原件。';
}

function problemOn(page) {
  const statements=page.blocks.filter(block=>block.boardRole==='statement');
  const anchors=statements.length ? statements : page.blocks.filter(block=>['html','markdown'].includes(block.type)).slice(0,1);
  const text=anchors.map(block=>[block.id,block.markdown??block.html??block.content??'']);
  return createHash('sha256').update(JSON.stringify([anchors.length ? null : page.title,text])).digest('hex');
}

// DSH spawn starts with an empty conversation. Bound its separate prompt and
// tool view too: new tools mounted for a teacher must never reach a helper.
export function installHelperIsolation(ctx) {
  // DSH projects workspace instructions and runtime hints separately from the
  // system prompt. Filter before the child admits messages so neither its
  // model context nor its native provider session log carries the parent files.
  ctx.on('agent/pre-step', async ({agent}, next) => {
    const decision = await next();
    if (decision.kind === 'reject' || !agent.id.startsWith(prefix)) return decision;
    const messages = decision.messages.filter(message =>
      message.role !== 'user' || message.source?.kind === 'user');
    return messages.length === decision.messages.length ? decision : { ...decision, messages };
  }, {prepend:true});
  // The agent loop refreshes cwd immediately before transport. Some providers
  // also attach the full native session log when passed a session ID. Temporary
  // helpers deliver through their local activation and need neither on the wire.
  ctx.on('llm/stream', async function* (options, next) {
    const {sessionId, ...request} = options;
    if (!sessionId?.startsWith(prefix)) {
      yield* next();
      return;
    }
    const messages = request.messages.filter(message =>
      message.role !== 'user' || message.source?.kind === 'user');
    yield* ctx.llm.stream({...request, messages});
  }, {prepend:true});
  ctx.on('agent/created',({agent})=>{
    if (!agent.id.startsWith(prefix)) return;
    agent.ctx.tools.restrict({allow:['todo_write','read','read_image'].filter(name=>lessonHelperToolAllowed(agent.id,name))});
  });
  ctx.on('system-prompt/assemble',async (assembly,context,next)=>{
    if (!context.agent?.id.startsWith(prefix)) return next();
    return {
      sections:[
        {name:'lesson-helper',interpolate:false,text:'你是老师临时请来的课堂助手。只依据这次提供的任务和材料工作。核对依据，把结论和不确定处交还老师。用普通答复交回结果，指出未核实的内容。制作互动教具时可以交回独立的 HTML、SVG 或 Canvas。'},
      ],
      contexts:[],
      variables:{},
    };
  },true);
}

function receipt(result) {
  return {taskId:result.id,sessionId:result.childSessionId,answer:result.answer??result.summary};
}

async function produce({agent,store,teacher,runId,signal,subagents,route},{id,task,files}) {
  const childId=prefix+randomUUID();
  childFiles.set(childId,files);
  let activation;
  const dispose=()=>{if(activation)void activation.dispose().catch(()=>{});};
  signal.addEventListener('abort',dispose,{once:true});
  try {
    const sources=[...files.values()].map(file=>({name:file.name,path:file.path}));
    activation=await subagents.startActivation({
      childId,provider:'spawn',label:'临时课堂助手',delivery:'caller',signal,
      request:{parent:agent,agentOptions:route,prompt:[{type:'text',text:task+
        (sources.length?'\n本次委派允许读取这些课程原件：'+JSON.stringify(sources):'')}]},
    });
    if(signal.aborted)dispose();
    const result=await activation.result;
    signal.throwIfAborted();
    const answer=visibleAssistantText((result.output??[]).filter(block=>block.type==='text').map(block=>block.text).join('\n'));
    if(result.stopReason!=='completed' || !answer.trim())
      throw Error('临时助手未交回完整结果'+(answer.trim()?'。已收到：'+answer:'。可以重试或继续处理。'));
    return await store.mutate(draft=>{
      signal.throwIfAborted();
      const run=draft.runs[runId];
      if(!run||['cancelled','interrupted','error'].includes(run.status))throw Error('这次课堂已结束。');
      return (run.helperResults??={})[id]??={id,teacherId:teacher.id,childSessionId:activation.childId,answer};
    });
  }finally{
    signal.removeEventListener('abort',dispose);
    childFiles.delete(childId);
  }
}

export function mountLessonHelper({agent,store,teacher,runId,signal,subagents,route}) {
  return agent.ctx.tools.register({
    name:'delegate_task',description:'把具体任务交给独立助手，结果返回发起老师。只提供当前任务需要的信息，可随附本课允许查阅的原件。其他老师的交接使用相应联系人。',
    parameters:object({task:string('任务说明，含必要的题面、摘录以及需要交回的结果'),
      fileIds:{type:'array',items:string('本课允许助手阅读的资料 ID')}},['task']),
    output:textOutput,
    async execute(args,exec) {
      const activeSignal=AbortSignal.any([exec.signal,signal].filter(Boolean));
      activeSignal.throwIfAborted();
      const run=store.getRun(runId);
      if(!run || !args.task?.trim())throw Error('请提供当前课堂需要委派的任务。');
      const task=args.task.trim(), files=new Map();
      const course=teacher.courseId && store.getCourse(teacher.courseId);
      for(const fileId of new Set(args.fileIds??[])){
        const file=course && course.materials.find(item=>item.id===fileId);
        if(!file?.sha256 || !file.path || (await verifyEvidenceFile(course.workDir,file.path,file.sha256)).problem)
          throw Error('找不到可验证的本课原件：'+fileId);
        files.set(file.path,{...file,root:course.workDir});
      }
      const identity=[run.userMessageId||run.requestId||runId,teacher.id,task,[...files.values()].map(file=>[file.id,file.sha256])];
      const id='task-'+createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0,26);
      if(run.helperResults?.[id])return JSON.stringify(receipt(run.helperResults[id]));
      if(!pending.has(store))pending.set(store,new Map());
      const jobs=pending.get(store),key=runId+'/'+id;
      if(!jobs.has(key))jobs.set(key,produce({agent,store,teacher,runId,signal:activeSignal,subagents,route},
        {id,task,files}).finally(()=>jobs.delete(key)));
      const result=await jobs.get(key);
      activeSignal.throwIfAborted();
      return JSON.stringify(receipt(result));
    },
  });
}

// Expand only a draft produced for this teacher in this run (or its API
// retry). The usual board_widget path owns preview, conflict detection and ink.
export function resolveHelperWidget(input,{store,teacher,run}) {
  if (input.draftId===undefined) return input;
  const draft=store.getRun(run.id)?.helperResults?.[input.draftId];
  if (!draft?.pageId || !draft.html || draft.teacherId!==teacher.id || run.teacherId!==teacher.id) throw Error('当前课堂找不到这份可发布的教具草稿。');
  if (Object.keys(input).some(key=>!['draftId'].includes(key))) throw Error('草稿沿用委派时的原题页。');
  const page=store.getBoard(teacher.id).pages.find(page=>page.id===draft.pageId);
  if (!page || problemOn(page)!==draft.problem) throw Error('原题已变更，请按新题面重新委派。');
  return {kind:'html',pageId:draft.pageId,blockId:'widget-'+draft.id,title:draft.title,html:draft.html};
}
