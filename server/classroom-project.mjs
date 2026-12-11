import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {promisify} from 'node:util';
import {classroomFailure} from './classroom-budget.mjs';

export const localProjectRef=Object.freeze({id:'future-self-lite',version:'1.0.0'});
const sample=new URL('./vendor/openmaic-projects/future-self-lite/',import.meta.url);
const execute=promisify(execFile);
const digest=text=>createHash('sha256').update(text).digest('hex');
const fail=(message,status=422,code='PBL_LOCAL_REQUEST')=>classroomFailure(message,code,status);
const now=()=>new Date().toISOString();
const knownSource=['PLAN.md','src/main.py'];
let installed;
let running=0;
const waiting=[];
async function acquireSandbox(signal){
  signal?.throwIfAborted();
  if(running<2 && !waiting.length){
    running++;
    return;
  }
  await new Promise((resolve,reject)=>{
    const enter=()=>{
      signal?.removeEventListener('abort',cancel);
      resolve();
    };
    const cancel=()=>{
      waiting.splice(waiting.indexOf(enter),1);
      reject(signal.reason);
    };
    waiting.push(enter);
    signal?.addEventListener('abort',cancel,{once:true});
  });
}

async function loadProject(){
  return installed ??= (async()=>{
    const runtime=await import('./vendor/openmaic-director/director.cjs');
    const read=resource=>fs.readFile(new URL(resource,sample),'utf8');
    const descriptor=JSON.parse(await read('project.json'));
    const project=runtime.projectSchema.parse(descriptor.definition);
    const files=Object.fromEntries(await Promise.all(knownSource.map(async name=>[name,await read('skeleton/'+name)])));
    const evaluations=Object.fromEntries(await Promise.all(Object.entries(descriptor.runtime.evaluations).map(async ([id,name])=>
      [id,{...JSON.parse(await read(name)),resources:{'tests/check.py':await read('tests/check.py')}}])));
    const teaching=Object.fromEntries(await Promise.all(descriptor.teaching.map(async entry=>[
      entry.stage,(await Promise.all([...entry.documents,...entry.sections.map(section=>section.path)].map(read))).join('\n\n'),
    ])));
    return {runtime,project,files,evaluations,teaching};
  })().catch(error=>{installed=undefined;throw error;});
}

async function sandbox(files,args,signal){
  if(process.platform!=='linux')throw fail('本机项目代码评测需要 Linux 上的 Bubblewrap。课堂资料和项目进度仍可查看。',503,'PBL_SANDBOX_UNAVAILABLE');
  await acquireSandbox(signal);
  let directory;
  try{
    signal?.throwIfAborted();
    directory=await fs.mkdtemp(path.join(os.tmpdir(),'mentory-project-'));
    for(const [name,text] of Object.entries(files)){
      const destination=path.join(directory,name);
      await fs.mkdir(path.dirname(destination),{recursive:true});
      await fs.writeFile(destination,text,{mode:0o600});
    }
    // The learner's code can only see the frozen source, toolchain and bounded temporary storage.
    const argv=['--unshare-all','--unshare-user','--disable-userns','--new-session','--die-with-parent','--clearenv',
      '--setenv','PATH','/usr/bin','--setenv','LANG','C.UTF-8','--setenv','PYTHONDONTWRITEBYTECODE','1',
      '--ro-bind','/usr','/usr','--symlink','usr/bin','/bin','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
      '--proc','/proc','--dev','/dev','--size','16777216','--tmpfs','/tmp','--ro-bind',directory,'/project','--chdir','/project',
      '/usr/bin/prlimit','--cpu=8','--as=268435456','--nproc=32','--nofile=64','--fsize=1048576','--',...args];
    try{
      const {stdout,stderr}=await execute('bwrap',argv,{signal,timeout:20000,maxBuffer:96*1024});
      return {state:'exited',exitCode:0,stdout,stderr};
    }catch(error){
      signal?.throwIfAborted();
      if(error.code==='ENOENT' || error.stderr?.startsWith('bwrap:'))
        throw fail('本机 Bubblewrap 沙箱无法启动。请确认已安装且允许用户命名空间。',503,'PBL_SANDBOX_UNAVAILABLE');
      return {state:error.killed?'timed_out':'exited',exitCode:Number.isInteger(error.code)?error.code:null,
        stdout:error.stdout?.slice(0,12000)??'',stderr:error.stderr?.slice(0,12000)??''};
    }
  }finally{
    try{
      if(directory)await fs.rm(directory,{recursive:true,force:true});
    }finally{
      const next=waiting.shift();
      if(next)next();
      else running--;
    }
  }
}

function studyIdentity(classroom,{sceneId,artifactId,version}){
  const scope=['video',classroom.courseId,classroom.classroomId,artifactId,version];
  return digest(JSON.stringify([...scope,sceneId,localProjectRef])).slice(0,32);
}
function hasProjectScene(classroom,sceneId){
  if(sceneId==='mentory-local-'+localProjectRef.id && classroom.formatVersion===4)return true;
  const reference=classroom.scenes.find(scene=>scene.id===sceneId)?.content.projectV3;
  return reference?.id===localProjectRef.id && reference.version===localProjectRef.version;
}
const step=stage=>stage.kind==='produce'?stage.writes:stage.kind==='check'?stage.checker:
  stage.kind==='mentor_say'?(stage.agent==='discussion'?'teaching':'recap'):stage.kind;

function projectView(study,installed){
  const {runtime,project}=installed;
  const stage=runtime.currentStage(project,study.state) ?? project.milestones.at(-1).stages.at(-1);
  const milestone=runtime.currentMilestone(project,study.state);
  const current=study.state.collected[milestone?.id];
  const completed=study.state.status==='completed';
  const stageKey=milestone?.id+':'+study.state.position.stageIndex;
  const actions=runtime.projectTransitions.allowedStudentActions(project,study.state);
  if(!completed && stage.kind==='produce'){
    if(stage.compileBeforeReview && !study.compileHash)actions.push('compile');
    if(current?.[stage.writes] && !current[stage.writes+'ReviewCompleted'] &&
      (!stage.compileBeforeReview || study.compileHash))actions.push('review');
  }
  if(!completed && stage.kind==='mentor_say' && stage.agent==='mentor' && study.opened.includes(stageKey))actions.push('next');
  return {
    id:study.id,title:project.title,revision:study.revision,onboardingCompleted:true,state:study.state,stage,
    role:stage.agent??(current?.remediation?'coder':null),actions,files:Object.keys(study.files),
    reportAvailable:completed,completedFilesAvailable:completed,environmentId:study.id,
    environment:{state:'running',ready:true},recovery:null,busy:false,
    milestones:project.milestones.map(m=>({id:m.id,title:m.title,optional:!!m.optional,stages:m.stages.map(step)})),
    task:milestone?{title:milestone.title,goal:milestone.contract}:undefined,
    messages:study.messages,roleRun:null,
    needsOpening:!completed && !!stage.agent && !study.opened.includes(stageKey),
    decisions:(milestone?.decisions??[]).flatMap(id=>project.decisions.filter(item=>item.id===id).map(
      ({id,prompt,responseType,requiresRationale,options})=>({id,prompt,responseType,requiresRationale,options:options.map(({id,label})=>({id,label}))}))),
    questions:(stage.checker==='quiz'?milestone?.quiz??[]:[]).map(({q,options,explain},index)=>({q,options,
      ...(current?.quiz&&{feedback:{passed:!current.quiz.wrong.includes(index),selectedAnswer:current.quiz.answers[index],explanation:explain}})})),
    evaluation:study.evaluation?{id:study.evaluation.id,state:study.evaluation.state,stdout:'',stderr:'',
      isolatedSources:true,purpose:study.evaluation.purpose}:null,
  };
}

function workbench(study,view){
  return {environmentId:study.id,revision:study.revision,epoch:1,canEdit:view.actions.includes('edit'),
    canRun:view.actions.includes('compile'),canManageFiles:false,planning:view.stage.writes==='plan',commands:[],terminals:[]};
}

export function createClassroomProjects(dataDir){
  const queues=new Map(), subscriptions=new Map();
  const directory=path.join(dataDir,'classroom-projects');
  const save=async study=>{
    await fs.mkdir(directory,{recursive:true,mode:0o700});
    const target=path.join(directory,study.id+'.json'), tmp=target+'.'+randomUUID();
    try{
      await fs.writeFile(tmp,JSON.stringify(study),{mode:0o600,flag:'wx'});
      await fs.rename(tmp,target);
    }finally{await fs.rm(tmp,{force:true});}
  };
  const read=async id=>fs.readFile(path.join(directory,id+'.json'),'utf8').then(JSON.parse,error=>{
    if(error.code==='ENOENT')return null;
    throw error;
  });
  const snapshot=(study,data)=>{
    const view=projectView(study,data);
    return {view,workbench:workbench(study,view)};
  };
  const notify=(study,data)=>{
    const chunk='event: learning\ndata: '+JSON.stringify(snapshot(study,data))+'\n\n';
    for(const channel of subscriptions.get(study.id)??[]){
      if(channel.writableLength>512*1024)channel.end();
      else channel.write(chunk);
    }
  };
  const exclusive=(id,task)=>{
    const promise=(queues.get(id)??Promise.resolve()).catch(()=>{}).then(task);
    queues.set(id,promise);
    return promise.finally(()=>{if(queues.get(id)===promise)queues.delete(id);});
  };

  return async function handle({classroom,input,signal,response,tutor}){
    const {sceneId,endpoint,method,params={},payload={}}=input;
    if(!hasProjectScene(classroom,sceneId))throw fail('没有找到这个课堂项目。',404);
    const id=studyIdentity(classroom,input);
    const data=await loadProject();
    const {runtime,project}=data;
    const lifecycle=runtime.projectTransitions;
    const subscribe=async()=>{
      const study=await read(id);
      if(params.id!==id || !study)throw fail('没有找到这个学习记录。',404);
      const channels=subscriptions.get(id)??new Set();
      subscriptions.set(id,channels);
      channels.add(response);
      response.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store'});
      response.write('event: learning\ndata: '+JSON.stringify(snapshot(study,data))+'\n\n');
      const timer=setInterval(()=>response.write('event: observed\ndata: '+JSON.stringify({id})+'\n\n'),15000);
      try{
        if(!signal.aborted)await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      }finally{
        clearInterval(timer);
        channels.delete(response);
        if(!channels.size)subscriptions.delete(id);
        response.end();
      }
    };
    if(endpoint==='events' && method==='GET')return subscribe();

    return exclusive(id,async()=>{
      signal.throwIfAborted();
      let study=await read(id);
      if(method==='GET' && endpoint==='study' && params.project==='1')
        return {hero:runtime.projectHeroDetails(project),started:!!study,studyId:study?.id??null,
          reportAvailable:study?.state.status==='completed'};
      if(method==='POST' && endpoint==='study' && payload.action==='open'){
        if(!study){
          study={id,revision:1,state:lifecycle.startOrchestration(project).state,files:{...data.files},messages:[],
            opened:[],seen:[],events:[],evaluation:null};
          await save(study);
        }
        return projectView(study,data);
      }
      if(!study || id!==(method==='GET'?params.id:payload.studyId))
        throw fail('没有找到这个学习记录。',404);
      const view=projectView(study,data);
      if(method==='GET' && endpoint==='study'){
        if(params.file===undefined)return view;
        if(!Object.hasOwn(study.files,params.file))throw fail('没有找到这个项目文件。',404);
        const text=study.files[params.file];
        return {text,hash:digest(text),changes:null};
      }
      if(method==='GET' && endpoint==='workspace')return workbench(study,view);
      if(method==='GET' && endpoint==='report' && view.reportAvailable){
        const milestones=view.milestones.map((item,index)=>({...item,status:study.state.milestones[index].status}));
        return {studyId:id,project:{...localProjectRef,title:project.title},revision:study.revision,requiredComplete:true,
          milestones,counts:{},truncated:false,evidence:[],
          outcomes:Object.entries(study.state.collected).map(([milestoneId,state])=>({milestoneId,tests:state.tests?.status??null,
            quiz:state.quiz?{score:state.quiz.score,total:state.quiz.total,attempt:state.quiz.attempt}:null,
            reflected:!!state.recapCompleted})),
          conversations:[{role:'mentor',milestone:milestones.at(-1).id,truncated:false,
            messages:study.messages.map((message,index)=>({...message,sequence:index+1,at:message.at??0}))}]};
      }
      if(method!=='POST' || endpoint!=='study')throw fail('这个项目操作在本机不可用。',404);
      const cmd=payload.command;
      if(!cmd || !/^[a-f0-9-]{36}$/.test(cmd.id??''))throw fail('项目操作缺少有效编号。');
      const commandHash=digest(JSON.stringify(cmd));
      const receipt=study.seen.find(item=>typeof item==='string'?item===cmd.id:item.id===cmd.id);
      if(receipt){
        if(typeof receipt!=='string' && receipt.hash!==commandHash)
          throw fail('这个操作编号已用于另一份请求，请重新提交。',409,'PBL_COMMAND_CONFLICT');
        return {view,result:{}};
      }
      if(cmd.revision!==study.revision)throw fail('项目已在其他窗口更新，请刷新再试。',409,'PROGRESS_CHANGED');
      if(view.reportAvailable)throw fail('这个项目已经完成，可以查看学习记录。',409);
      const milestone=runtime.currentMilestone(project,study.state);
      const stage=runtime.currentStage(project,study.state);
      const stageKey=milestone.id+':'+study.state.position.stageIndex;
      const current=study.state.collected[milestone.id];
      const source=Object.fromEntries(Object.entries(study.files).filter(([name])=>name.startsWith('src/')));
      const sourceHash=digest(JSON.stringify(source));
      const apply=transition=>{
        study.state=transition.state;
        study.events.push(...transition.events.map(event=>({...event,at:now()})));
      };
      const record=kind=>{
        const common={id:randomUUID(),milestoneId:milestone.id,revision:study.revision,kind};
        const plan=study.files['PLAN.md'];
        apply(lifecycle.recordArtifact(project,study.state,kind==='plan'?
          {...common,contentHash:digest(plan),contentLength:plan.length}:{...common,value:sourceHash}));
      };
      const ask=async text=>{
        const agent=stage.agent??'coder';
        const role=project.agents[agent];
        const reply=await tutor({instructions:role.systemPrompt+'\n'+project.agents.commonRules,
          material:data.teaching[stageKey]??milestone.contract,stage,files:study.files,
          recent:study.messages,text});
        if(text)study.messages.push({role:'user',text,at:Date.now()});
        study.messages.push({role:'assistant',text:reply,at:Date.now()});
      };

      switch(cmd.type){
        case 'prepare':
          break;
        case 'begin':
          if(view.needsOpening){
            await ask('');
            study.opened.push(stageKey);
            if(stage.kind==='mentor_say' && stage.agent==='discussion')apply(lifecycle.completeTeaching(project,study.state));
          }
          break;
        case 'chat': {
          if(!view.actions.includes('chat'))throw fail('当前项目步骤不支持讨论。');
          if(typeof cmd.text!=='string' || cmd.text.length>64_000)
            throw fail('项目讨论的单条文字最多 64000 字。',422,'PBL_CHAT_TEXT_INVALID');
          const text=cmd.text.trim();
          if(!text)throw fail('请先输入要讨论的问题。');
          await ask(text);
          break;
        }
        case 'decide':
          apply(lifecycle.submitDecision(project,study.state,{...cmd,recordId:randomUUID()}));
          break;
        case 'save': {
          const currentText=study.files[cmd.path];
          if(!view.actions.includes('edit') || !Object.hasOwn(study.files,cmd.path) ||
            stage.writes==='plan' && cmd.path!=='PLAN.md' || stage.writes!=='plan' && cmd.path==='PLAN.md')
            throw fail('当前项目步骤不能修改这个文件。',403);
          if(digest(currentText)!==cmd.expectedHash)throw fail('这份文件已经更新，请重新打开。',409,'PBL_FILE_CHANGED');
          if(typeof cmd.text!=='string'||cmd.text.length>64_000)throw fail('项目文件超过 64000 字。',413);
          study.files[cmd.path]=cmd.text;
          study.compileHash=null;
          study.evaluation=null;
          if(stage.kind==='produce')record(stage.writes);
          if(current.tests)study.state.collected[milestone.id]={...study.state.collected[milestone.id],tests:null};
          break;
        }
        case 'compile': {
          if(stage.kind!=='produce' || stage.writes!=='code')throw fail('当前项目步骤不能检查代码。');
          const checked=await sandbox(source,['/usr/bin/python3','-c',
            'import pathlib; [compile(p.read_bytes(),str(p),\"exec\") for p in pathlib.Path(\"src\").glob(\"*.py\")]'],signal);
          if(checked.exitCode!==0)throw fail(checked.stderr.trim()||'本地代码检查未通过。',422,'PBL_COMPILE');
          study.compileHash=sourceHash;
          break;
        }
        case 'evaluate': {
          if(!view.actions.includes('evaluate') || stage.checker!=='tests')throw fail('当前项目步骤不能运行评测。');
          const spec=data.evaluations[milestone.id], evaluationId=randomUUID(), startedAt=now();
          const observed=await sandbox(source,['/usr/bin/sh','-c',runtime.evaluationCommand(spec,evaluationId,source)],signal);
          study.evaluation={id:evaluationId,state:observed.state,sourceHash,startedAt,
            outcome:runtime.evaluationOutcome(spec,evaluationId,observed,Object.keys(source))};
          break;
        }
        case 'collect': {
          const evaluation=study.evaluation;
          if(!evaluation || evaluation.id!==cmd.evaluationId || evaluation.sourceHash!==sourceHash)
            throw fail('文件已变更，请重新运行项目评测。',409,'PBL_STALE_EVALUATION');
          apply(lifecycle.recordEvaluation(project,study.state,{...evaluation.outcome,id:evaluation.id,evaluator:'local-bubblewrap',
            milestoneId:milestone.id,stageIndex:study.state.position.stageIndex,
            revision:{id:sourceHash,sourceHash},decisionRecordIds:Object.values(current.decisionRecordIds),
            planArtifactId:current.plan?.id,codeArtifactId:current.code?.id,
            startedAt:evaluation.startedAt,completedAt:now()},{remediationId:randomUUID()}));
          study.evaluation=null;
          break;
        }
        case 'quiz': {
          if(stage.checker!=='quiz' || !Array.isArray(cmd.answers) || !cmd.answers.every(Number.isSafeInteger))
            throw fail('请先完成项目测验。');
          const result=runtime.judgeQuiz(milestone.quiz,cmd.answers);
          apply(lifecycle.recordQuiz(project,study.state,{id:randomUUID(),attempt:(current.quiz?.attempt??0)+1,
            passed:result.ok,score:result.score,total:result.total,wrong:result.wrong,answers:cmd.answers}));
          break;
        }
        case 'review':
          if(!view.actions.includes('review'))throw fail('当前产物还不能提交回顾。');
          await ask('');
          apply(lifecycle.completeArtifactReview(project,study.state,stage.writes));
          break;
        case 'next':
          if(stage.kind==='produce'){
            if(stage.compileBeforeReview && study.compileHash!==sourceHash)throw fail('请先运行代码检查。');
            if(!current[stage.writes])throw fail('请先编辑并保存当前产物。');
            if(!current[stage.writes+'ReviewCompleted'])throw fail('请先完成本步回顾。');
          }
          if(stage.kind==='mentor_say' && stage.agent==='mentor' && stage.skill && !current.recapCompleted)
            apply(lifecycle.completeRecap(project,study.state));
          apply(lifecycle.completeCurrentStage(project,study.state));
          break;
        default: throw fail('这个项目操作在本机不可用。',404);
      }
      signal.throwIfAborted();
      study.revision++;
      study.seen.push({id:cmd.id,hash:commandHash});
      await save(study);
      notify(study,data);
      return {view:projectView(study,data),result:{}};
    }).catch(error=>{
      if(error.name==='InvalidEngineTransitionError')throw fail(error.message,409,error.code);
      throw error;
    });
  };
}
