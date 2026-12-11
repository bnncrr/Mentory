import { randomUUID } from 'node:crypto';

export function respond(res, reply) {
  res.writeHead(200, {'content-type':'text/event-stream'});
  const event = body => res.write(`event: ${body.type}\ndata: ${JSON.stringify(body)}\n\n`);
  event({type:'message_start',message:{id:randomUUID(),type:'message',role:'assistant',model:reply.model ?? 'deepseek-flash',content:[],usage:{input_tokens:100,output_tokens:0}}});
  const calls=reply.calls??(reply.tool?[reply]:[]);
  let index=0;
  if(reply.intro){
    event({type:'content_block_start',index,content_block:{type:'text',text:''}});
    event({type:'content_block_delta',index,delta:{type:'text_delta',text:reply.intro}});
    event({type:'content_block_stop',index});
    index++;
  }
  const blocks=calls.length?calls:[reply];
  for(const item of blocks){
    const block = item.tool ? {type:'tool_use',id:randomUUID(),name:item.tool,input:{}} : {type:'text',text:''};
    const delta = item.tool ? {type:'input_json_delta',partial_json:JSON.stringify(item.input)} : {type:'text_delta',text:item.text};
    event({type:'content_block_start',index,content_block:block});
    event({type:'content_block_delta',index,delta});
    if(reply.error){
      event({type:'error',error:{type:'invalid_request_error',message:reply.error}});
      res.end();
      return;
    }
    event({type:'content_block_stop',index});
    index++;
  }
  event({type:'message_delta',delta:{stop_reason:reply.stopReason ?? (calls.length ? 'tool_use' : 'end_turn')},usage:{output_tokens:20}});
  event({type:'message_stop'});
  res.end();
}
