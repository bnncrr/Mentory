import fs from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';

const deepseek='https://api.deepseek.com';
const prices=new Map([
  ['deepseek-flash',[2,8]],['deepseek-v4-flash',[2,8]],
  ['deepseek-chat',[2,8]],['deepseek-reasoner',[2,8]],['deepseek-v4-pro',[9,27]],
]);

export function parseLiveArgs(args, {values=[],flags=[]}={}) {
  const parsed={};
  for (let index=0;index<args.length;index++){
    const name=args[index].slice(2);
    if(!args[index].startsWith('--') || Object.hasOwn(parsed,name))
      throw Error('验收参数无效或重复。');
    if(flags.includes(name)){parsed[name]=true;continue;}
    if(!values.includes(name) || !args[index+1] || args[index+1].startsWith('--'))
      throw Error('验收参数无效或缺少值。');
    parsed[name]=args[++index];
  }
  return parsed;
}

export function liveLimits(args) {
  const maxCny=Number(args['max-cny']);
  const maxSeconds=Number(args['max-seconds']);
  if(!args['key-file'] || !(maxCny>0 && Number.isFinite(maxCny)) ||
    !Number.isSafeInteger(maxSeconds) || maxSeconds<1 || maxSeconds>3600)
    throw Error('真实验收需要显式提供 --key-file、正数 --max-cny 和 1 至 3600 秒的 --max-seconds。');
  return {maxCny,maxSeconds};
}

export async function paidSession(args,{fetchImpl=globalThis.fetch}={}) {
  const limits=liveLimits(args);
  const key=(await fs.readFile(args['key-file'],'utf8')).trim();
  if(!/^sk\x2d[A-Za-z0-9_-]+$/.test(key))throw Error('DeepSeek Key 文件应只包含一把有效格式的 Key。');
  const started=Date.now();
  const signal=AbortSignal.timeout(limits.maxSeconds*1000);
  const calls=[];
  let reservedCny=0;
  const allowedLocal=new Set();
  const fetch=async (input,init)=>{
    signal.throwIfAborted();
    const request=new Request(input,init);
    const target=new URL(request.url);
    if(allowedLocal.has(target.origin))
      return fetchImpl(request,{redirect:'error',signal:AbortSignal.any([signal,request.signal])});
    if(target.origin!==deepseek || target.search || target.username || target.password ||
      request.method!=='POST' || !['/anthropic/v1/messages','/chat/completions'].includes(target.pathname))
      throw Error('验收拦截了未知外部请求。');
    const auth=request.headers.get('authorization');
    const apiKey=request.headers.get('x-api-key');
    if(!(auth || apiKey) || (auth && auth!=='Bearer '+key) || (apiKey && apiKey!==key))
      throw Error('验收拦截了凭据不匹配的请求。');
    const body=await request.clone().text();
    const payload=JSON.parse(body);
    const price=prices.get(payload.model);
    const maxTokens=payload.max_tokens;
    if(!price || !Number.isSafeInteger(maxTokens) || maxTokens<1 || maxTokens>384000)
      throw Error('验收无法为该模型请求计算费用上限。');
    // Use the published model input context as a hard bound, including cached input,
    // provider formatting, or content whose token count cannot be inferred locally.
    const reserve=(1000000*price[0]+maxTokens*price[1])/1000000;
    if(reservedCny+reserve>limits.maxCny)throw Error('达到已授权的 DeepSeek 费用上限。');
    signal.throwIfAborted();
    reservedCny+=reserve;
    const call={route:target.pathname,model:payload.model,reserveCny:reserve,status:'unknown'};
    calls.push(call);
    const response=await fetchImpl(request,{redirect:'error',signal:AbortSignal.any([signal,request.signal])});
    call.status=response.status;
    return response;
  };
  return {fetch,signal,allowLocal(origin){
    const url=new URL(origin);
    if(url.protocol!=='http:' || url.hostname!=='127.0.0.1' || !url.port)throw Error('验收实例必须使用临时回环地址。');
    allowedLocal.add(url.origin);
  },remaining(){
    signal.throwIfAborted();
    return Math.max(1,limits.maxSeconds*1000-(Date.now()-started));
  },report(){
    return {...limits,reservedCny,calls:structuredClone(calls),elapsedMs:Date.now()-started};
  }};
}

export async function waitLive(session,check,label) {
  while(!session.signal.aborted) {
    const result=await check();
    if(result)return result;
    await delay(Math.min(250,session.remaining()),undefined,{signal:session.signal});
  }
  throw Error('验收超时 '+label);
}
