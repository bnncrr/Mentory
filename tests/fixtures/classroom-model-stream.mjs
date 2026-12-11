export const classroomStreamReply='先比较两次观察的条件。';
const toolId='call_1';
export function streamClassroomReply(res,protocol,model,tool,{agentId='tutor',text=classroomStreamReply}={}) {
  const argumentsForAgent=JSON.stringify({agentId,instruction:'用一句话回答。'});
  res.writeHead(200,{'content-type':'text/event-stream'});
  const event=value=>res.write('event: '+value.type+'\ndata: '+JSON.stringify(value)+'\n\n');
  if(protocol==='openai-responses'){
    const summary={id:'resp_1',model,created_at:1,status:'completed',output:[],usage:{input_tokens:10,output_tokens:5,total_tokens:15}};
    event({type:'response.created',response:{...summary,status:'in_progress'}});
    if(tool){
      const item={id:'fc_1',type:'function_call',call_id:toolId,name:'call_agent',arguments:'',status:'in_progress'};
      event({type:'response.output_item.added',output_index:0,item});
      event({type:'response.function_call_arguments.delta',item_id:item.id,output_index:0,delta:argumentsForAgent});
      event({type:'response.function_call_arguments.done',item_id:item.id,output_index:0,arguments:argumentsForAgent});
      const done={...item,arguments:argumentsForAgent,status:'completed'};
      event({type:'response.output_item.done',output_index:0,item:done});
      summary.output=[done];
    }else{
      const item={id:'msg_1',role:'assistant',type:'message',content:[],status:'in_progress'};
      event({type:'response.output_item.added',output_index:0,item});
      event({type:'response.content_part.added',item_id:item.id,output_index:0,content_index:0,part:{type:'output_text',text:'',annotations:[]}});
      event({type:'response.output_text.delta',item_id:item.id,output_index:0,content_index:0,delta:text});
      const done={...item,status:'completed',content:[{type:'output_text',text,annotations:[]}]};
      event({type:'response.output_item.done',output_index:0,item:done});
      summary.output=[done];
    }
    event({type:'response.completed',response:summary});
  }else if(protocol==='anthropic-messages'){
    event({type:'message_start',message:{id:'msg_1',type:'message',role:'assistant',model,content:[],usage:{input_tokens:10,output_tokens:0}}});
    const content_block=tool?{type:'tool_use',id:toolId,name:'call_agent',input:{}}:{type:'text',text:''};
    event({type:'content_block_start',index:0,content_block});
    const delta=tool?{type:'input_json_delta',partial_json:argumentsForAgent}:{type:'text_delta',text};
    event({type:'content_block_delta',index:0,delta});
    event({type:'content_block_stop',index:0});
    event({type:'message_delta',delta:{stop_reason:tool?'tool_use':'end_turn'},usage:{output_tokens:5}});
    event({type:'message_stop'});
  }else{
    const delta=tool?{role:'assistant',tool_calls:[{index:0,id:toolId,type:'function',
      function:typeof tool==='object'?tool:{name:'call_agent',arguments:argumentsForAgent}}]}:{role:'assistant',content:text};
    for(const [part,finish_reason] of [[delta,null],[{},tool?'tool_calls':'stop']]){
      res.write('data: '+JSON.stringify({id:'chatcmpl-1',object:'chat.completion.chunk',created:1,model,
        choices:[{index:0,delta:part,finish_reason}]})+'\n\n');
    }
    res.write('data: [DONE]\n\n');
  }
  res.end();
}
