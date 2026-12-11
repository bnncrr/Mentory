// The upload declaration shares the JSON transport's byte ceiling. File
// contents use the separate streaming route and do not count toward it.
export const jsonRequestBytes=70*1024*1024;

export function* materialUploadRequests(target,items,createId,maxBytes=jsonRequestBytes) {
  const encoder=new TextEncoder();
  const bytes=value=>encoder.encode(JSON.stringify(value)).byteLength;
  const newRequest=()=>({...target,id:createId(),items:[],streaming:true});
  let request=newRequest(), size=bytes(request);
  for(const item of items){
    const entry=bytes(item);
    if(size+entry+Number(request.items.length>0)>maxBytes && request.items.length){
      yield request;
      request=newRequest();
      size=bytes(request);
    }
    if(size+entry>maxBytes)throw Error('有一份资料的导入信息超过请求体积限制。');
    size+=entry+Number(request.items.length>0);
    request.items.push(item);
  }
  if(request.items.length)yield request;
}
