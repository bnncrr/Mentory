import assert from 'node:assert/strict';
import test from 'node:test';
import {upstreamImport} from '../server/runtime/bootstrap.mjs';
import {keepNativeToolAvailable} from '../server/runtime/index.mjs';

const {projectToolUpdates}=await upstreamImport('@deepseek-ai/dsh-llm');
const tool = name=>({name,description:name,parameters:{type:'object',properties:{}}});

test('续段第一轮的工具都处于延迟状态时保留一个本轮已授权工具', ()=>{
  const active=[tool('board_read'),tool('board_write')];
  const history={tools:[tool('old_scope')],updates:[{messageId:'roster-change',additions:active}]};
  const messages=[{id:'roster-change',role:'developer',content:active.map(({name})=>({type:'tool-addition',toolName:name}))},
    {id:'student',role:'user',content:[{type:'text',text:'现在可以继续，讲清之前我圈的地方。'}]}];
  const config={provider:'deepseek-official',model:'deepseek-flash',messages,tools:active,toolHistory:history};
  const project=request=>projectToolUpdates(request.messages,request.tools,'addition-only',request.toolHistory);
  assert.ok(project(config).tools.every(tool=>tool.deferLoading));
  const repaired=keepNativeToolAvailable(config,projectToolUpdates);
  const actual=project(repaired);
  assert.deepEqual(actual.tools.map(({name,deferLoading})=>[name,deferLoading===true]),[['board_read',false],['board_write',true]]);
  assert.equal(actual.messages.at(-1),messages.at(-1));
  assert.deepEqual(actual.messages[0].content,[{type:'tool-addition',toolName:'board_write'}]);
  assert.deepEqual(history.tools,[tool('old_scope')]);
  assert.equal(keepNativeToolAvailable(repaired,projectToolUpdates),repaired);
  const other={...config,provider:'external-connection'};
  assert.equal(keepNativeToolAvailable(other,projectToolUpdates),other);
});
