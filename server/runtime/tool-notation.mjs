import {randomUUID} from 'node:crypto';

// Only human-readable typesetting fields are eligible. A filename, selector,
// program, HTML block or tool name must never be repaired this way.
const prose={
  record_learning:new Set(['summary','attempt','hints','unresolved','nextStep']),
  board_write:new Set(['markdown']),
  board_problem:new Set(['statement','step']),
  board_solve:new Set(['statement','work','lines']),
};

function checkArguments(name,raw){
  try {
    const value=JSON.parse(raw);
    return value && typeof value==='object' && !Array.isArray(value)?{valid:true}:null;
  }catch{}
  if(!Object.hasOwn(prose,name) || raw.length>160000)return null;
  const mark='REPAIR'+randomUUID().replaceAll('-','');
  let quoted=false,escaped='',tagged='',repairs=0,ambiguous=false;
  for(let i=0;i<raw.length;i++){
    const c=raw[i];
    if(c==='"')quoted=!quoted;
    if(c!=='\\' || !quoted){escaped+=c;tagged+=c;continue;}
    const next=raw[++i];
    if(!next)return null;
    if('"\\/bfnrtu'.includes(next)){
      // "\ne", "\frac", ... may mean either a valid JSON control character
      // or a literal math command. Ask the teacher for that call alone.
      if('bfnrt'.includes(next) && /[a-zA-Z]/.test(raw[i+1]??''))ambiguous=true;
      escaped+=c+next;tagged+=c+next;continue;
    }
    // Only add a missing backslash. JSON.parse must validate every other
    // byte, including properly closed strings, brackets and object fields.
    escaped+=c+c+next;tagged+=mark+next;repairs++;
  }
  if(!repairs || quoted)return null;
  let decoded;
  try{decoded=JSON.parse(tagged);JSON.parse(escaped);}catch{return null;}
  if(!decoded || typeof decoded!=='object'||Array.isArray(decoded))return null;
  let verified=0;
  for(const [key,value] of Object.entries(decoded)){
    if(key.includes(mark))return null;
    if(!JSON.stringify(value).includes(mark))continue;
    if(!prose[name].has(key))return null;
    const texts=['lines','hints'].includes(key)?value:[value];
    if(!Array.isArray(texts)||texts.some(item=>typeof item!=='string'))return null;
    for(const t of texts)verified+=t.split(mark).length-1;
  }
  if(verified!==repairs)return null;
  return {arguments:escaped,ambiguous};
}

const invalidNativeInput=chunk=>chunk.type==='finish' && chunk.reason?.kind==='error' &&
  chunk.reason.failure?.code==='MALFORMED_RESPONSE' && chunk.reason.failure.message==='DeepSeek Messages stream: tool input is invalid JSON';

// The native adapter yields closed calls with their original IDs before it
// validates the whole response. Hold tool blocks until that validation ends.
// On this single documented failure we can reconstruct closed args. DSH still
// performs tool routing, schema validation, permissions, execution and review.
export async function* teachingToolStream(source,rejected,{deepSeekMessages=false}={}){
  let queue=[],bytes=0,buffering=false,bypass=false;
  const callIds=new Set();
  let repeatedId=false;
  for await(const chunk of source){
    if(deepSeekMessages && chunk.type==='block-end' && chunk.block.type==='tool-call'){
      repeatedId ||= callIds.has(chunk.block.id);
      callIds.add(chunk.block.id);
    }
    if(repeatedId && chunk.type==='finish'){
      // Keep a real provider failure. Reject an otherwise valid response before
      // DSH publishes and dispatches the tool batch, even after buffering ends.
      yield ['error','aborted'].includes(chunk.reason.kind)?chunk:{
        type:'finish',reason:{kind:'error',failure:{
          code:'MALFORMED_RESPONSE',message:'DeepSeek Messages stream: duplicate tool call id',
        }},
      };
      return;
    }
    if(bypass){yield chunk;continue;}
    if(chunk.type==='block-start' && chunk.blockType==='tool-call')buffering=true;
    if(!buffering){yield chunk;continue;}
    queue.push(chunk);bytes+=chunk.argumentsDelta?.length??chunk.text?.length??0;
    if(bytes>500000 || queue.length>24000){
      yield*queue;queue=[];bypass=true;continue;
    }
    if(chunk.type!=='finish')continue;
    const calls=queue.filter(c=>c.type==='block-end' && c.block.type==='tool-call');
    if(!invalidNativeInput(chunk)){yield*queue;return;}
    // A repaired batch must still identify each rejection by its original call ID.
    if(new Set(calls.map(({block})=>block.id)).size!==calls.length){yield chunk;return;}
    const repairs=new Map();
    for(const {index,block} of calls){
      const result=checkArguments(block.name,block.arguments);
      if(!result){yield chunk;return;}
      if(!result.valid)repairs.set(index,{...result,id:block.id,name:block.name});
    }
    if(!repairs.size){yield chunk;return;}
    for(const part of repairs.values())if(part.ambiguous)rejected.set(part.id,part.name);
    for(const c of queue){
      const repair=repairs.get(c.index);
      if(c.type==='finish'){yield {type:'finish',reason:{kind:'tool-calls'}};return;}
      if(repair && c.type==='tool-call-delta'){
        if(c.name)yield {...c,argumentsDelta:''};
      }else if(repair && c.type==='block-end'){
        yield {type:'tool-call-delta',index:c.index,id:repair.id,argumentsDelta:repair.arguments};
        yield {...c,block:{...c.block,arguments:repair.arguments}};
      }else yield c;
    }
  }
  if(queue.length)throw Error('工具调用提前中断，尚未保存。');
}
// Providers can return internal call notation as ordinary text. Keep native
// tool events untouched and remove only the protocol projection students see.
export function visibleAssistantText(text,{streaming=false}={}){
  let visible=String(text??'').replace(/<[|｜]+DSML[|｜]+\s*calls\s*>[\s\S]*?(?:<\/[|｜]+DSML[|｜]+\s*calls\s*>|$)/giu,'')
    .replace(/<[|｜]+DSML[|｜]+[^>]*(?:>[\s\S]*$|$)/giu,'');
  if(streaming){
    const start=visible.lastIndexOf('<');
    const tail=start>=0?visible.slice(start):'';
    if(start>=0 && /^<(?:(?:[|｜]{1,2})(?:D(?:S(?:M(?:L)?)?)?)?)?$/iu.test(tail))visible=visible.slice(0,start);
  }
  return visible;
}
