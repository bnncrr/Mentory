import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createZstdDecompress} from 'node:zlib';

// The same public, replay-aware accounting used by the native token meter.
// It validates attempt boundaries, reconciles providers' cache conventions and
// consumes a final receipt once even when both the message and stream contain it.
const requireRuntime=createRequire(new URL('../.runtime/package.json',import.meta.url));
const {deriveTurnTokenUsage}=await import(pathToFileURL(requireRuntime.resolve('@deepseek-ai/dsh-token-meter/client')));
const cache=new WeakMap();
const interesting=new Set(['turn/start','turn/end','step/start','step/end','assistant/message','assistant/attempt','llm/retry','llm/retry-started']);
const missing=error=>{if(error.code!=='ENOENT')throw error;return [];};
const dirs=async root=>(await fs.readdir(root,{withFileTypes:true}).catch(missing)).filter(entry=>entry.isDirectory());
const localDay=time=>{
  if(time==null)return null;
  const date=new Date(time);
  if(!Number.isFinite(+date))return null;
  return [date.getFullYear(),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0')].join('-');
};

function sessionOwners(roster,native){
  const owners=new Map(), ambiguous=new Set();
  function claim(session,id){
    if(!session||!id||ambiguous.has(session))return;
    if(owners.has(session)&&owners.get(session)!==id){owners.delete(session);ambiguous.add(session);}
    else owners.set(session,id);
  }
  for(const teacher of roster.teachers){
    for(const session of teacher.sessions)claim(session,teacher.id);
    const bot=native.bots?.[teacher.botId] || Object.values(native.bots||{}).find(b=>b.mindalongTeacherId===teacher.id);
    if(!bot)continue;
    for(const id of [bot.id,bot.sessionId,...(bot.segments||[]).map(s=>s.sessionId)])claim(id,teacher.id);
  }
  for(const group of roster.groups){
    const room=native.rooms?.[group.roomId];
    if(!room)continue;
    claim(room.id,group.id);
    for(const session of Object.values(room.sessions||{}))claim(session,group.id);
    for(const segments of Object.values(room.segments||{}))for(const part of segments)claim(part.sessionId,group.id);
  }
  return owners;
}

function receiptModel(routes){
  const models=[...new Set((routes||[]).map(r=>r.model).filter(Boolean))].sort();
  return models.length>1?'多模型（'+models.join('、')+'）':models[0]||'模型未记录';
}
function accountingEvent(event){
  const {turn,step,usage,message,stream}=event.data;
  // Discard messages, reasoning and tool bodies before keeping the turn in memory.
  const data={turn,step};
  if(event.type==='assistant/message'||event.type==='assistant/attempt'){
    data.usage=usage;
    data.message={source:{model:message?.source?.model||'',provider:message?.source?.provider||''}};
    data.stream=(stream||[]).filter(record=>record.type==='chunk'&&record.chunk?.type==='usage');
  }
  return {type:event.type,data};
}

// DSH commits newline-terminated JSONL records. A partial append at EOF may
// belong to a running model request; it cannot invalidate earlier receipts.
async function* committedLines(stream){
  let pending='';
  for await(const chunk of stream.setEncoding('utf8')){
    const text=pending+chunk;
    let start=0, newline;
    while((newline=text.indexOf('\n',start))!==-1){
      yield text.slice(start,newline);
      start=newline+1;
    }
    pending=text.slice(start);
  }
}

async function readSession(file,id){
  const input=createReadStream(file);
  const decoded=file.endsWith('.zstd')?input.pipe(createZstdDecompress()):input;
  if(decoded!==input)input.on('error',error=>decoded.destroy(error));
  let header,turn,seenSeed=false;
  const rows=[];
  try{
    for await(const line of committedLines(decoded)){
      if(!line)continue;
      const event=JSON.parse(line);
      if(!header){
        if(event.type!=='session'||event.id!==id)throw Error('会话身份不一致');
        header=event;continue;
      }
      if(event.type==='session/end-seed'&&event.data?.inherited===true){
        rows.length=0;turn=null;seenSeed=true;continue;
      }
      if(!interesting.has(event.type))continue;
      if(event.type==='turn/start')turn=[];
      if(!turn)continue;
      turn.push(accountingEvent(event));
      if(event.type==='turn/end'){
        const receipt=deriveTurnTokenUsage(turn);
        const routes=receipt ? receipt.routes : turn.filter(e=>e.type==='assistant/message').map(e=>e.data.message.source);
        rows.push({time:event.time,model:receiptModel(routes),input:receipt ? receipt.totalTokens-receipt.outputTokens : null,output:receipt?.outputTokens??null});
        turn=null;
      }
    }
    if(!header||header.isSeeded&&!seenSeed)throw Error('会话继承边界不完整');
    return rows;
  }finally{decoded.destroy();input.destroy();}
}

async function nativeReceipts(store,roster){
  const harness=path.join(store.dataDir,'harness'),root=path.join(harness,'sessions');
  const native=JSON.parse(await fs.readFile(path.join(harness,'bot','state.json'),'utf8').catch(error=>{
    if(error.code==='ENOENT')return '{}';throw error;
  }));
  const owners=sessionOwners(roster,native),logs=new Map();
  for(const project of await dirs(root)){
    const projectDir=path.join(root,project.name);
    for(const session of await dirs(projectDir)){
      if(!owners.has(session.name))continue;
      // A duplicated session directory cannot establish a unique transcript.
      logs.set(session.name,logs.has(session.name)?null:path.join(projectDir,session.name));
    }
  }
  const rows=[];let unreadable=0;
  let memo=cache.get(store);
  if(!memo){memo=new Map();cache.set(store,memo);}
  for(const [id,folder] of logs){
    if(!folder){unreadable++;continue;}
    try {
      const generations=(await fs.readdir(folder,{withFileTypes:true})).filter(f=>f.isFile()).flatMap(f=>{
        const match=/^session(?:\.v([1-9]\d*))?\.jsonl(?:\.zstd)?$/.exec(f.name);
        return match?[{version:Number(match[1]||0),name:f.name}]:[];
      }).sort((a,b)=>b.version-a.version);
      if(!generations.length)continue;
      const latest=generations[0];
      if(generations[1]?.version===latest.version||latest.version>4){unreadable++;continue;}
      const file=path.join(folder,latest.name), stat=await fs.stat(file,{bigint:true});
      const signature=[stat.ino,stat.mtimeNs,stat.size].join(':');
      let saved=memo.get(file);
      if(!saved||saved.signature!==signature){
        saved={signature,rows:await readSession(file,id)};
        if(memo.size>=512)memo.delete(memo.keys().next().value);
        memo.set(file,saved);
      }
      for(const row of saved.rows)rows.push({...row,contact:owners.get(id)});
    }catch{unreadable++;}
  }
  return {rows,unreadable};
}

function savedReceipts(roster){
  const rows=[];
  for(const run of roster.completed){
    const u=run.usage;
    // Reuse the native counter validator for older per-run aggregates. Mock
    // replies with totalTokens:0 have no input/output receipt and stay unknown.
    const source={provider:'saved',model:run.model||''}, step={turn:1,step:1};
    const receipt=u && deriveTurnTokenUsage([
      {type:'turn/start',data:step},{type:'step/start',data:step},
      {type:'assistant/message',data:{...step,message:{source},stream:[],usage:u}},
      {type:'step/end',data:step},{type:'turn/end',data:step},
    ]);
    rows.push({time:run.date,contact:run.contact,model:run.model||'模型未记录',
      input:receipt?receipt.totalTokens-receipt.outputTokens:null,output:receipt?.outputTokens??null});
  }
  return rows;
}

export async function modelUsage(store,{timeZone}={}){
  const calendar=timeZone && new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'});
  const dayAt=calendar?time=>{
    if(time==null || !Number.isFinite(+new Date(time)))return null;
    return calendar.format(new Date(time));
  }:localDay;
  const roster=store.getUsageRoster();
  let {rows,unreadable}=await nativeReceipts(store,roster);
  let source='native';
  // Never add two differently-grained ledgers. Some imported workspaces have
  // saved lesson receipts but no original native sessions.
  if(!rows.some(row=>row.input!==null)){
    const fallback=savedReceipts(roster);
    if(fallback.some(row=>row.input!==null)||!rows.length){rows=fallback;source='saved';}
  }
  const buckets=new Map();
  for(const {time,contact,model,input,output} of rows){
    const day=dayAt(time);
    const key=JSON.stringify([day,contact,model]);
    const bucket=buckets.get(key)||{day,contact,model,input:0,output:0,recorded:0,missing:0};
    if(input===null)bucket.missing++;
    else{bucket.recorded++;bucket.input+=input;bucket.output+=output;}
    buckets.set(key,bucket);
  }
  const contacts=[...roster.teachers,...roster.groups].map(({id,name,course,courseId})=>({id,name,course,courseId}));
  return {source,unreadable,contacts,buckets:[...buckets.values()]};
}
