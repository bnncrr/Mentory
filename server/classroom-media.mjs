import {localSetting} from './config.mjs';
import {classroomFailure} from './classroom-budget.mjs';
import {validateNativeClassroomContent} from './classroom-artifact.mjs';

const providers={
  image:{setting:'OPENAI_IMAGE',base:'https://api.openai.com/v1',adapter:'generateWithOpenAIImage',limit:2*1024*1024},
  video:{setting:'SEEDANCE',base:'https://ark.cn-beijing.volces.com',adapter:'generateWithSeedance',limit:4*1024*1024},
};
const working=new Set();
const failure=(message,code,status=503)=>classroomFailure(message,'CLASSROOM_MEDIA_'+code,status);

export function classroomMediaCapabilities(){
  return Object.fromEntries(Object.entries(providers).map(([kind,{setting}])=>
    [kind,!!(localSetting(setting+'_KEY') && localSetting(setting+'_MODEL'))]));
}

async function boundedBytes(response,limit){
  if(!response.ok || !response.body || Number(response.headers.get('content-length'))>limit)
    throw Error('Unexpected media response');
  const reader=response.body.getReader(),chunks=[];
  let size=0;
  try{
    for(;;){
      const {value,done}=await reader.read();
      if(done)break;
      size+=value.byteLength;
      if(size>limit)throw Error('Media too large');
      chunks.push(value);
    }
    return Buffer.concat(chunks,size);
  }finally{await reader.cancel().catch(()=>{});}
}

export async function generateClassroomMedia({kind,prompt,signal,roomId,fetchImpl=fetch}){
  const provider=Object.hasOwn(providers,kind)?providers[kind]:null;
  if(!provider || typeof prompt!=='string' || !prompt.trim() || prompt.length>1500)
    throw failure('请选择媒体类型并填写生成要求。','REQUEST',422);
  if(!classroomMediaCapabilities()[kind])
    throw failure('本机尚未配置这种媒体的供应商和模型。','PROVIDER');
  if(working.has(roomId) || working.size>=2)throw failure('有课堂媒体正在生成，请稍后重试。','BUSY',429);
  working.add(roomId);
  try{
    const mod=await import('./vendor/openmaic-director/director.cjs');
    const {setting,base,adapter,limit}=provider;
    const config={apiKey:localSetting(setting+'_KEY'),model:localSetting(setting+'_MODEL'),baseUrl:base,
      fetchImpl:async (url,init)=>{
        if(new URL(url).origin!==new URL(base).origin)throw Error('Unexpected media endpoint');
        const response=await fetchImpl(url,{...init,signal,redirect:'error'});
        const payload=await boundedBytes(response,4*1024*1024);
        return new Response(payload,{status:response.status,headers:{'Content-Type':'application/json'}});
      }};
    const result=await mod[adapter](config,kind==='image'?{prompt,width:1024,height:1024}:
      {prompt,aspectRatio:'16:9',resolution:'480p',duration:5},{signal});
    let bytes;
    if(result.base64){
      if(result.base64.length>Math.ceil(limit/3)*4)throw Error('Media too large');
      bytes=Buffer.from(result.base64,'base64');
    }else{
      const url=new URL(result.url);
      const hosts=(localSetting(setting+'_DOWNLOAD_HOSTS')||'').split(',').map(value=>value.trim().toLowerCase());
      if(url.protocol!=='https:' || url.username || url.password || url.port || !hosts.includes(url.hostname))
        throw failure('媒体下载主机尚未配置。','DOWNLOAD_HOST');
      bytes=await boundedBytes(await fetchImpl(url,{signal,redirect:'error'}),limit);
    }
    const mime=kind==='video'?'video/mp4':bytes[0]===0xff?'image/jpeg':'image/png';
    const src='data:'+mime+';base64,'+bytes.toString('base64');
    const element={id:'generated-media',type:kind,src,alt:'生成的课堂图示',left:0,top:0,width:240,height:135,rotate:0};
    validateNativeClassroomContent({type:'slide',canvas:{id:'media-sample',viewportSize:1000,viewportRatio:.5625,elements:[element]}});
    return {src,width:result.width,height:result.height};
  }catch(error){
    if(error.code?.startsWith('CLASSROOM_MEDIA_'))throw error;
    throw failure(signal.aborted?'媒体生成已中断。':'供应商没有返回可归档的媒体。','UPSTREAM',502);
  }finally{working.delete(roomId);}
}
