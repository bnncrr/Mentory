import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server/app.mjs';
import {bootUpstream} from '../server/runtime/bootstrap.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

const output = resolve('test-results');
await mkdir(output,{recursive:true});
const data = await mkdtemp(join(output,'mentory-capability-'));
const serviceName = 'arithmetic-fixture';
const note = '本机测试文档记录数值为 42。';
const instructions = 'fixture-square-instructions';
const traces = [];
const failures = [];
const requests = [];
let fetches = 0;
let active, childCatalog, discoveredTool;
const tool = (tool,input) => ({tool,input});
const isMcp = name => name.startsWith('mcp__');
const receipt = body => {
  const result = body.messages.flatMap(message=>message.content ?? []).findLast(block=>block?.type==='tool_result');
  return typeof result?.content === 'string' ? result.content : result?.content?.map(block=>block.text).join('\n') ?? '';
};
function reply(res,id,result) {
  res.writeHead(200,{'content-type':'application/json'});
  res.end(JSON.stringify({jsonrpc:'2.0',id,result}));
}

const fixture = createServer(async(req,res)=>{
  try{
    if(req.url==='/public-note'){
      assert.equal(req.method,'GET');
      assert.equal(req.headers.authorization,undefined);
      assert.equal(req.headers['x-api-key'],undefined);
      fetches++;
      res.writeHead(200,{'content-type':'text/plain; charset=utf-8'});
      return res.end(note);
    }
    if(req.url==='/mcp'){
      if(req.method!=='POST'){
        res.writeHead(405,{allow:'POST'});
        return res.end();
      }
      const wire=JSON.parse(Buffer.concat(await Array.fromAsync(req)));
      traces.push(wire.method);
      if(wire.method==='server/discover'){
        res.writeHead(200,{'content-type':'application/json'});
        return res.end(JSON.stringify({jsonrpc:'2.0',id:wire.id,error:{code:-32601,message:'Method not found'}}));
      }
      if(wire.method==='initialize')return reply(res,wire.id,{
        protocolVersion:wire.params.protocolVersion,
        serverInfo:{name:'Fixture arithmetic only',version:'1.0.0'},
        capabilities:{tools:{}},
        instructions,
      });
      if(wire.method==='notifications/initialized'){
        res.writeHead(202);
        return res.end();
      }
      if(wire.method==='tools/list')return reply(res,wire.id,{tools:[{
        name:'square_plus_one',description:'Square an integer and add one.',
        inputSchema:{type:'object',properties:{value:{type:'integer'}},required:['value'],additionalProperties:false},
      }]});
      if(wire.method==='tools/call'){
        assert.equal(wire.params.name,'square_plus_one');
        assert.equal(wire.params.arguments.value,7);
        return reply(res,wire.id,{content:[{type:'text',text:'fixture arithmetic result 50'}]});
      }
      throw new Error('Unexpected MCP method '+wire.method);
    }
    if(!req.url.endsWith('/messages')){
      res.writeHead(200,{'content-type':'application/json'});
      return res.end('{"data":[{"id":"deepseek-flash"}]}');
    }
    const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    const names=body.tools?.map(row=>row.name) ?? [];
    if(names.includes('structured_output') && JSON.stringify(body.system).includes('临时请来的课堂助手')){
      childCatalog=names;
      assert.ok(!JSON.stringify(body.system).includes(instructions));
      return respond(res,tool('structured_output',{summary:'本地独立验算为 50。'}));
    }
    if(!active || !names.length || !JSON.stringify(body.messages).includes(active.prompt)){
      return respond(res,{text:'本机验收继续。'});
    }
    requests.push({phase:active.phase,mcp:names.filter(isMcp),
      attach:names.includes('attach_capability'),web:names.includes('web_fetch'),
      instructions:JSON.stringify(body.system).includes(instructions)});
    const step=active.steps[active.cursor++];
    if(step){
      const next=typeof step==='function'?step(names,receipt(body)):step;
      if(next.tool)assert.ok(names.includes(next.tool),active.phase+' missing '+next.tool);
      respond(res,next);
    }else respond(res,{text:'本机工具验收完成。'});
  }catch(error){
    failures.push(error.message);
    res.writeHead(500,{'content-type':'application/json'});
    res.end('{"error":{"type":"api_error","message":"Capability fixture assertion failed"}}');
  }
});
await new Promise(done=>fixture.listen(0,'127.0.0.1',done));
const baseUrl='http://127.0.0.1:'+fixture.address().port;
const config={port:0,dataDir:join(data,'data'),baseUrl,model:'deepseek-flash',lessonReview:false,
  snapshotService:{capture:async(draft,{id})=>({id,pageId:draft.pageId,board:draft.board})}};
let app,origin;
async function api(path, input) {
  const response=await fetch(origin+path,input && {method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify(input),signal:AbortSignal.timeout(40_000)});
  const value=await response.json();
  assert.ok(response.ok,value.error ?? path);
  return value;
}
async function turn(teacherId, phase, prompt, steps) {
  active={phase,prompt,steps,cursor:0};
  const {runId}=await api('/api/messages',{teacherId,text:prompt});
  const deadline=Date.now()+35_000;
  for(;;){
    assert.deepEqual(failures,[]);
    const run=await api('/api/runs/'+runId);
    if(['complete','error','cancelled','interrupted'].includes(run.status)){
      assert.equal(run.status,'complete',run.error);
      assert.ok(active.cursor>=steps.length);
      active=undefined;
      return;
    }
    assert.ok(Date.now()<deadline,'Capability turn timed out: '+phase);
    await delay(60);
  }
}
const discoveryCount=()=>traces.filter(method=>['server/discover','initialize','tools/list'].includes(method)).length;
const stdioLog=join(data,'stdio-starts.log');
async function stdioCount(){
  const text=await readFile(stdioLog,'utf8').catch(error=>{
    if(error.code==='ENOENT')return '';
    throw error;
  });
  return text.split('\n').filter(Boolean).length;
}
async function setMode(previousMode,mode){
  for(let at=0;at<200;at++){
    const response=await fetch(origin+'/api/settings/agent-access',{method:'POST',
      headers:{'content-type':'application/json'},body:JSON.stringify({previousMode,mode})});
    const value=await response.json();
    if(response.ok){assert.equal(value.mode,mode);return;}
    assert.equal(response.status,409,value.error);
    await delay(30);
  }
  throw Error('Agent access never became idle');
}
async function restart(){
  await app?.close();
  app = await createApp(config);
  origin = await app.listen();
}

async function approveStdio(binding){
  const source=join(data,'arithmetic-stdio.mjs');
  await writeFile(source,`import {appendFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
appendFileSync(process.argv[2],'started\\n');
for await(const line of createInterface({input:process.stdin})){
  const packet=JSON.parse(line);
  if(packet.id===undefined)continue;
  const ok=packet.method==='initialize'?{
    protocolVersion:packet.params.protocolVersion,
    serverInfo:{name:'Local approved fixture',version:'1.0.0'},
    capabilities:{tools:{}}
  }:packet.method==='tools/list'?{tools:[{
    name:'stdio_ping',description:'Check fixture readiness.',
    inputSchema:{type:'object',properties:{},additionalProperties:false}
  }]}:packet.method==='tools/call'?{content:[{type:'text',text:'local stdio fixture reply'}]}:undefined;
  const value=ok?{result:ok}:{error:{code:-32601,message:'Method not found'}};
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:packet.id,...value})+'\\n');
}
`);
  await app.close();
  app=undefined;
  const owner=await bootUpstream({...config,home:join(config.dataDir,'harness'),agentAccess:'danger-full-access'});
  try{
    const item=await owner.bots.capabilityEndpoint('capability-save',{
      name:'approved-fixture',kind:'mcp',transport:'stdio',command:process.execPath,args:[source,stdioLog],
    });
    assert.equal(item.approved,true,'native owner endpoint approved this isolated stdio program');
    await owner.bots.capabilityEndpoint('bot-capability',{botId:binding.runtimeBotId,name:item.name,attached:true});
    const agent=await owner.bots.resolveAgent(binding.upstreamSessionId);
    await owner.bots.ensureCapabilities(agent.id);
    assert.ok(owner.ctx.tools.definitions(agent).some(tool=>tool.name.includes('__stdio_ping')));
    assert.ok(await stdioCount()>0,'approved command really ran in the full-access private scope');
  }finally{
    await owner.close();
  }
}

try{
  app=await createApp(config);
  origin=await app.listen();
  await setMode('workspace-write','danger-full-access');
  const {course,teacher}=await api('/api/courses',{name:'本机工具范围'});
  const {teacher:other}=await api('/api/courses/'+course.id+'/teachers',{name:'另一个老师'});
  const {group}=await api('/api/courses/'+course.id+'/groups',{name:'合成算术讨论',teacherIds:[teacher.id,other.id]});
  await turn(teacher.id,'save-and-attach','请保存并挂载我给出的本机合成算术 MCP。',[
    tool('save_capability',{name:serviceName,kind:'mcp',transport:'streamable-http',
      url:baseUrl+'/mcp',description:'仅测试整数的运算。'}),
    (_names,text)=>{
      assert.match(text,/Saved arithmetic-fixture/);
      return tool('attach_capability',{name:serviceName});
    },
    (_names,text)=>{
      assert.match(text,/Attached arithmetic-fixture/);
      return {text:'本机算术服务已挂载。'};
    },
  ]);
  await turn(teacher.id,'private-mcp','请在私聊中用刚才的算术 MCP 算 7 的平方加一。',[
    names=>{
      discoveredTool=names.find(name=>isMcp(name) && name.includes('square_plus_one'));
      assert.ok(discoveredTool,'mounted MCP tool must be offered in the next private model request');
      return tool(discoveredTool,{value:7});
    },
    (_names,text)=>{
      assert.match(text,/fixture arithmetic result 50/);
      return {text:'MCP 的回执是 50。'};
    },
  ]);
  const baselineDiscovery=discoveryCount();

  await turn(teacher.id,'temporary-helper','请请临时助手独立核验数字。',[
    tool('delegate_task',{task:'独立核验一组数字。',material:'7×7+1',deliverable:'answer'}),
    (_names,text)=>{
      assert.match(text,/独立验算为 50/);
      return {text:'临时助手已独立核对。'};
    },
  ]);
  assert.deepEqual(childCatalog?.sort(),['structured_output']);
  const helperDiscovery=discoveryCount()-baselineDiscovery;

  await turn(group.id,'group','本群只讨论术语，请确认发言。',[
    names=>{
      assert.ok(!names.some(isMcp) && !names.includes('attach_capability') && !names.includes('web_fetch'));
      return {text:'群内只用本课材料。'};
    },
  ]);
  const groupDiscovery=discoveryCount()-baselineDiscovery-helperDiscovery;

  const binding=app.store.getTeacher(teacher.id);
  await approveStdio(binding);
  await restart();
  await turn(teacher.id,'restore-full','恢复本机全权限课堂并确认工具已经加载。',[
    names=>{
      assert.ok(names.some(name=>name.includes('__stdio_ping')));
      assert.ok(names.includes(discoveredTool));
      return {text:'本会话的旧能力已恢复。'};
    },
  ]);
  const beforeWorkspace=discoveryCount();
  const beforeStdio=await stdioCount();
  await setMode('danger-full-access','workspace-write');
  await restart();
  await turn(teacher.id,'workspace-write','在限写档恢复本课堂，确认权限。',[
    names=>{
      assert.ok(!names.some(isMcp) && !names.includes('attach_capability'));
      return {text:'课堂使用当前本机权限。'};
    },
  ]);
  const workspaceDiscovery=discoveryCount()-beforeWorkspace;
  const workspaceStdio=(await stdioCount())-beforeStdio;
  const beforeRestricted=discoveryCount();
  const beforeReadOnlyStdio=await stdioCount();
  await setMode('workspace-write','read-only');
  await restart();
  await turn(teacher.id,'read-only','请用普通网页读取查看这段合成文字。',[
    names=>{
      assert.ok(!names.some(isMcp) && !names.includes('attach_capability'));
      return tool('web_fetch',{url:baseUrl+'/public-note'});
    },
    (_names,text)=>{
      assert.match(text,/本机测试文档记录数值为 42/);
      return {text:'网页的文本记录为 42。'};
    },
  ]);
  const restrictedDiscovery=discoveryCount()-beforeRestricted;
  const restrictedStdio=(await stdioCount())-beforeReadOnlyStdio;
  assert.equal(fetches,1);
  assert.equal(traces.filter(item=>item==='tools/call').length,1);

  const report={passed:[helperDiscovery,groupDiscovery,workspaceDiscovery,restrictedDiscovery,workspaceStdio,restrictedStdio].every(value=>value===0),
    discoveredTool,privateMcpResult:50,allowedCredentialFreeWebFetches:fetches,
    discovery:{baselineDiscovery,helperDiscovery,groupDiscovery,workspaceDiscovery,restrictedDiscovery},
    approvedStdio:{fullAccessStarts:beforeStdio,workspaceStdio,restrictedStdio},requests,childCatalog};
  await writeFile(join(data,'result.json'),JSON.stringify(report,null,2)+'\n');
  console.log(join(data,'result.json'),JSON.stringify(report.discovery));
  assert.equal(report.passed,true,'MCP transport reached a scope without its capability');
  assert.ok(requests.filter(row=>['group','workspace-write','read-only'].includes(row.phase)).every(row=>!row.instructions));
}finally{
  await app?.close();
  fixture.closeAllConnections();
  await new Promise(done=>fixture.close(done));
}
