import fs from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import {Readable} from 'node:stream';
import {EventEmitter} from 'node:events';
import {createApp} from '../../server/app.mjs';
import {classroomRate} from '../../server/classroom-budget.mjs';
import {classroomModelRevision} from '../../server/connections.mjs';
import {versionClassroomTts} from '../../server/classroom-tts.mjs';
import {nativeManifest} from './classroom-native.mjs';

function wave(text) {
  const bytes=Buffer.alloc(44+1600);
  bytes.write('RIFF',0);
  bytes.writeUInt32LE(bytes.length-8,4);
  bytes.write('WAVEfmt ',8);
  bytes.writeUInt32LE(16,16);
  bytes.writeUInt16LE(1,20);
  bytes.writeUInt16LE(1,22);
  bytes.writeUInt32LE(8000,24);
  bytes.writeUInt32LE(16000,28);
  bytes.writeUInt16LE(2,32);
  bytes.writeUInt16LE(16,34);
  bytes.write('data',36);
  bytes.writeUInt32LE(1600,40);
  bytes.writeInt16LE(text.codePointAt(0)%16000,44);
  return bytes;
}

export async function initializeInputs(root) {
  await fs.writeFile(path.join(root,'model.onnx'),'synthetic local voice');
  await fs.writeFile(path.join(root,'key'),'synthetic-classroom-key');
}

export async function recoveryApp(root,{onModel,onDirector,onAudio,omitUsage=false,sceneCount=4,availableVoices=[0,2],
  voiceModelId='synthetic-recovery',...overrides}={}) {
  const spec={id:voiceModelId,requiredFiles:['model.onnx'],voiceIds:availableVoices};
  const cloud=[];
  const clips=[];
  const voiceIds=[];
  const app=await createApp({
    dataDir:path.join(root,'data'),keyFile:path.join(root,'key'),baseUrl:'https://api.deepseek.com',
    classroomTtsModels:{pin:async()=>({spec,directory:root,source:'test'}),close:async()=>{}},
    classroomTtsPreflight:async ()=>{},
    classroomTtsEngine:async ()=>({
      GenerationConfig:class {constructor({sid}){this.sid=sid;}},
      OfflineTts:{createAsync:async()=>({numSpeakers:3,generateAsync:async ({text,generationConfig})=>{
        clips.push(text);
        voiceIds.push(generationConfig.sid);
        await onAudio?.(clips.length);
        return {text,samples:new Float32Array(800).fill(.3),sampleRate:8000};
      }})},
      writeWave(file,{text}){writeFileSync(file,wave(text));return true;},
    }),
    classroomFetch:async (url,init)=>{
      if (url!=='https://api.deepseek.com/chat/completions' ||
        new Headers(init.headers).get('authorization')!=='Bearer synthetic-classroom-key')
        throw Error('测试生成只能使用请求替身。');
      const request=JSON.parse(init.body);
      if(request.stream && onDirector)return onDirector(request);
      const {messages:[system,user]}=request;
      const actionPage=/^  (\d+)\. .* ← current$/m.exec(user.content)?.[1];
      const contentPage=/^第 (\d+) 个场景：/m.exec(user.content)?.[1];
      const nativeCast=system.content.startsWith('You are an expert instructional designer. Generate agent profiles');
      const stage=nativeCast||system.content.startsWith('按教案确定课堂成员。')?'cast':
        actionPage?'actions-'+actionPage:contentPage?'content-'+contentPage:'outline';
      const phase=stage+(/上一次输出不可用|Your previous output had these problems:/.test(user.content)?'-repair':'');
      cloud.push(phase);
      const replacement=await onModel?.(phase,{system:system.content,user:user.content,body:init.body});
      if(replacement instanceof Response)return replacement;
      const quiz=user.content.includes('（quiz）');
      const result=stage==='cast'?{agents:nativeCast?[
        {role:'teacher',name:'实验老师',voice:'sid:'+availableVoices[0]},
        {role:'assistant',name:'实验助教',voice:'sid:'+availableVoices.at(-1)},
        {role:'student',name:'观察搭档',voice:'sid:'+availableVoices.at(-1)},
      ]:[
        {role:'teacher',name:'实验老师',voiceId:0},
        {role:'companion',name:'观察搭档',voiceId:2},
        {role:'guest',name:'实验访谈嘉宾',voiceId:0},
      ]}:stage==='outline'?{outlines:Array.from({length:sceneCount},(_,index)=>({
        id:'outline-'+index,type:'slide',title:'观察 '+(index+1),description:'按照资料观察和解释',keyPoints:['比较实测值'],
      }))}:stage.startsWith('content-')?quiz
        ?nativeManifest({}).scenes.find(scene=>scene.type==='quiz').content.questions.map(question=>({...question,
          options:question.options.map(option=>({...option,value:option.value.toUpperCase()})),answer:question.answer.map(value=>value.toUpperCase()),
        }))
        :{elements:[{type:'text',left:50,top:60,width:500,height:60,content:'<p>观察实验读数</p>'}]}:
        user.content.includes('role: student')?[{type:'text',content:'老师解释实验读数的变化。'}]:[
        ['teacher','老师解释实验读数的变化。'],
        ['companion','同伴提出一个可以验证的猜想。'],
      ].map(([agentId,text])=>({type:'action',name:'speech',params:{agentId,text}}));
      return Response.json({...(omitUsage?{}:{usage:{prompt_tokens:40,completion_tokens:20}}),
        choices:[{finish_reason:'stop',message:{content:replacement ?? JSON.stringify(result)}}]});
    },...overrides,
  });
  return {app,cloud,clips,voiceIds};
}

export function stageRequest(app,url,input) {
  return new Promise(resolve=>{
    const req=Object.assign(Readable.from(input===undefined?[]:[Buffer.from(JSON.stringify(input))]),{
      url,method:input===undefined?'GET':'POST',headers:{host:'127.0.0.1','content-type':'application/json',
        'x-mentory-workspace':app.store.getWorkspace().id},
    });
    let status,headers;
    app.server.emit('request',req,Object.assign(new EventEmitter(),{
      setHeader(){},
      writeHead(code,fields){status=code;headers=fields;},
      end(body){
        resolve({status,value:headers?.['Content-Type']?.startsWith('application/json') && body?JSON.parse(body):body});
      },
    }));
  });
}

export async function videoExecution(app) {
  const {config}=app;
  const model=await versionClassroomTts(await config.classroomTtsModels.pin());
  return {connectionRevision:classroomModelRevision(config),baseUrl:config.baseUrl,model:config.model,
    rate:classroomRate(config.model,config.baseUrl),ttsModelId:model.spec.id,ttsVersion:model.version};
}

export async function submitVideoProposal(app,course,args,execution,{outcome='complete',beforeReply}={}) {
  const {store}=app;
  const run={id:randomUUID(),requestId:randomUUID(),teacherId:course.teacherId,userMessageId:randomUUID(),
    assistantMessageId:randomUUID(),status:'running'};
  await store.saveTurnWithMessage(run,{id:run.userMessageId,runId:run.id,role:'user',text:'请准备视频课堂。'});
  const {classroomId}=await store.videoClassrooms.propose(run,args,undefined,execution);
  await beforeReply?.(run,classroomId);
  if(outcome!=='complete'){
    await store.updateRun(run.id,{status:outcome});
    return {run,classroomId};
  }
  await store.settlePrivateTurn(run,{id:run.assistantMessageId,role:'assistant',text:'请确认计划。'},
    {status:'complete'},new AbortController().signal);
  const job=store.videoClassrooms.teacherJobs(course.teacherId).find(item=>item.proposalMessageId===run.assistantMessageId);
  return store.videoClassrooms.getJob(course.id,classroomId,job.id);
}
