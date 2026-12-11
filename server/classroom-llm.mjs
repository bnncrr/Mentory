import {providerModelOutput} from './model-selection.mjs';
import {classroomFailure} from './classroom-budget.mjs';

const protocolOf=connection=>connection.protocol??'deepseek';

function endpoints(connection) {
  const base=connection.baseUrl.replace(/\/+$/,'');
  const protocol=protocolOf(connection);
  if(protocol==='anthropic-messages'){
    const root=base.endsWith('/v1')?base:base+'/v1';
    return {root,url:root+'/messages'};
  }
  return {root:base,url:base+(protocol==='openai-responses'?'/responses':'/chat/completions')};
}

export function classroomTextRequest({connection,messages,maxTokens,temperature}) {
  const protocol=protocolOf(connection), {model,key}=connection;
  const headers={'Content-Type':'application/json'};
  if(key){
    if(protocol==='anthropic-messages')headers['x-api-key']=key;
    else headers.Authorization='Bearer '+key;
  }
  const {url}=endpoints(connection);
  const system=messages.filter(message=>message.role==='system').map(message=>message.content).join('\n\n');
  const input=messages.filter(message=>message.role!=='system');
  let payload;
  switch(protocol){
    case 'deepseek':
      // This field order also identifies the persisted generation prompt.
      payload={model,thinking:{type:'disabled'},messages,max_tokens:maxTokens??providerModelOutput(connection),temperature};
      break;
    case 'openai-completions':
      payload={model,messages,max_tokens:maxTokens??providerModelOutput(connection)};
      break;
    case 'openai-responses':
      payload={model,instructions:system,input,max_output_tokens:maxTokens??providerModelOutput(connection),store:false};
      break;
    case 'anthropic-messages':
      headers['anthropic-version']='2023-06-01';
      payload={model,system,messages:input,max_tokens:maxTokens??providerModelOutput(connection)??8192};
      break;
    default:
      throw classroomFailure('当前模型连接的协议无法用于视频课堂。','CLASSROOM_PROTOCOL_UNSUPPORTED');
  }
  return {url,protocol,headers,body:JSON.stringify(payload)};
}

function readText(protocol,payload) {
  if(protocol==='anthropic-messages'){
    const parts=payload.content?.filter(part=>part.type==='text' && typeof part.text==='string');
    const text=parts?.length?parts.map(part=>part.text).join(''):undefined;
    return {text,complete:['end_turn','stop_sequence'].includes(payload.stop_reason)};
  }
  if(protocol==='openai-responses'){
    const content=payload.output?.flatMap(item=>item.type==='message'?(item.content||[]):[]);
    if(content?.some(part=>part.type==='refusal'))return {complete:false};
    const parts=content?.filter(part=>part.type==='output_text' && typeof part.text==='string');
    const text=payload.output_text??(parts?.length?parts.map(part=>part.text).join(''):undefined);
    return {text,complete:payload.status==='completed'};
  }
  const choice=payload.choices?.[0];
  if(choice?.message?.refusal)return {complete:false};
  return {text:choice?.message?.content,complete:choice?.finish_reason==='stop'};
}

async function readProviderJson(request,fetchImpl,signal,idleMs){
  const idle=new AbortController();
  const transport=signal?AbortSignal.any([signal,idle.signal]):idle.signal;
  let timer;
  const touch=()=>{
    clearTimeout(timer);
    timer=setTimeout(()=>idle.abort(new DOMException('模型连接长时间未收到数据','TimeoutError')),idleMs).unref();
  };
  touch();
  try{
    const response=await fetchImpl(request.url,{method:'POST',redirect:'error',signal:transport,headers:request.headers,body:request.body});
    if(!response.ok)return {response};
    let payload;
    try{
      if(response.body?.getReader){
        // A transport can finish despite cancellation. Keep its usage receipt
        // while the job transaction still forbids writing new checkpoints.
        const reading=signal?.aborted?idle.signal:transport;
        const reader=response.body.getReader(), chunks=[];
        const stopped=()=>void reader.cancel(reading.reason).catch(()=>{});
        reading.addEventListener('abort',stopped,{once:true});
        try{
          for(;;){
            reading.throwIfAborted();
            const {done,value}=await reader.read();
            if(done)break;
            chunks.push(Buffer.from(value));touch();
          }
          reading.throwIfAborted();
          payload=JSON.parse(Buffer.concat(chunks));
        }finally{
          reading.removeEventListener('abort',stopped);
          reader.releaseLock();
        }
      }else payload=await response.json();
    }catch(error){
      transport.throwIfAborted();
      if(!(error instanceof SyntaxError))throw error;
    }
    return {response,payload};
  }finally{clearTimeout(timer);}
}

export async function callClassroomText(request,{signal,fetchImpl=fetch,streamIdleTimeoutMs=180000}={}) {
  signal?.throwIfAborted();
  const {response,payload}=await readProviderJson(request,fetchImpl,signal,streamIdleTimeoutMs);
  if(!response.ok)return {ok:false,status:response.status};
  if(!payload || typeof payload!=='object' || Array.isArray(payload))return {ok:true,status:response.status};
  const {protocol}=request, value=payload.usage;
  const usage=protocol==='anthropic-messages'||protocol==='openai-responses'?
    value&&{prompt_tokens:value.input_tokens,completion_tokens:value.output_tokens}:value;
  return {ok:true,status:response.status,received:true,usage,...readText(protocol,payload)};
}

export function createDiscussionTransport(fetchImpl,signal) {
  const active=new Map();
  let closed=false;
  return {
    async fetch(url,init) {
      if(closed)throw new DOMException('课堂讨论已结束','AbortError');
      const retired=new AbortController();
      const signals=[signal,retired.signal];
      if(init.signal)signals.push(init.signal);
      const transport=AbortSignal.any(signals);
      transport.throwIfAborted();
      const settled=Promise.withResolvers();
      active.set(settled.promise,retired);
      let reader,output,canceling;
      const finish=()=>{
        transport.removeEventListener('abort',aborted);
        reader?.releaseLock();
        active.delete(settled.promise);
        settled.resolve();
      };
      const cancel=reason=>{
        // Cancel can complete a pending read before the source has actually cleaned up.
        return canceling??=Promise.resolve().then(()=>reader.cancel(reason)).catch(()=>{
          console.warn('课堂讨论模型响应正文取消失败。');
        }).finally(finish);
      };
      const aborted=()=>{
        if(!reader)return; // Fetch may still return a response after the abort.
        void cancel(transport.reason);
        output?.error(transport.reason);
      };
      transport.addEventListener('abort',aborted,{once:true});
      try {
        const response=await fetchImpl(url,{...init,signal:transport});
        if(!response.body){
          finish();
          return response;
        }
        reader=response.body.getReader();
        const body=new ReadableStream({
          start(controller){output=controller;},
          async pull(controller) {
            try {
              const {value,done}=await reader.read();
              if(canceling)return;
              if(done){
                controller.close();
                finish();
              }else controller.enqueue(value);
            }catch(error){
              if(canceling)return;
              controller.error(error);
              finish();
            }
          },
          cancel,
        },{highWaterMark:0});
        const wrapped=new Response(body,response);
        Object.defineProperties(wrapped,{
          url:{value:response.url},
          redirected:{value:response.redirected},
          type:{value:response.type},
        });
        if(transport.aborted)aborted();
        return wrapped;
      }catch(error){
        if(reader)void cancel(error);
        else finish();
        throw error;
      }
    },
    async close() {
      closed=true;
      for(const request of active.values())request.abort();
      await Promise.all(active.keys());
    },
  };
}

export async function createDirectorLanguageModel({connection,signal,fetchImpl=fetch,assertConnection}) {
  const {createOpenAI,createAnthropic}=await import('./vendor/openmaic-director/director.cjs');
  const protocol=protocolOf(connection);
  const {root,url:expected}=endpoints(connection);
  const settings={baseURL:root,apiKey:connection.key||'local-connection',fetch:async (url,init)=>{
    signal.throwIfAborted();
    assertConnection?.();
    if(String(url)!==expected)throw Error('课堂讨论的请求地址与当前模型连接不符。');
    const body=JSON.parse(init.body);
    if(protocol==='deepseek')body.thinking={type:'disabled'};
    if(protocol==='openai-responses')body.store=false;
    const headers=new Headers(init.headers);
    if(!connection.key){
      headers.delete('authorization');
      headers.delete('x-api-key');
    }
    return fetchImpl(url,{...init,headers,body:JSON.stringify(body),signal,redirect:'error'});
  }};
  if(protocol==='anthropic-messages')return createAnthropic(settings).chat(connection.model);
  const openai=createOpenAI(settings);
  return protocol==='openai-responses'?openai.responses(connection.model):openai.chat(connection.model);
}
