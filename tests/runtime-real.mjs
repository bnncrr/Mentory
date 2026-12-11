// Opt-in, bounded live integration verification. No credentials enter fixtures/logs.
import { mkdir,writeFile,readFile } from 'node:fs/promises';
import { resolve,join } from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRuntime} from '../server/runtime/index.mjs';
import {createRequire} from 'node:module';
const repository=fileURLToPath(new URL('../',import.meta.url));
const keyFile=process.env.MENTORY_API_KEY_FILE;
if(!keyFile)throw Error('请用 MENTORY_API_KEY_FILE 指定真实运行时验收的凭据文件。');
process.env.PLAYWRIGHT_BROWSERS_PATH??=join(repository,'.tools','browsers');
const require=createRequire(import.meta.url);
const {chromium}=require('../.tools/node_modules/playwright');
const output=join(repository,'test-results','runtime-real');
const root=join(output,'attempt-'+Date.now());await mkdir(root,{recursive:true});
const browser=await chromium.launch({headless:true});
const page=await browser.newPage({viewport:{width:650,height:360}});
await page.setContent('<html lang="zh"><meta charset="utf-8"><body style="margin:0;background:#fcfaf3;font:40px sans-serif;padding:35px"><h3 style="font-size:26px">视觉与工具验收</h3><div style="display:flex;gap:70px"><span>12</span><span style="outline:7px solid #e6494f;outline-offset:12px;border-radius:50%">37</span><span>84</span></div><p style="font-size:20px">当前参数：弹性 1.7</p></body></html>');
const imagePath=join(root,'visual.png');await page.screenshot({path:imagePath});await browser.close();
let teacher={id:'runtime-live',name:'运行验收私教'};
const course={id:'runtime-course',name:'运行验收',workDir:join(root,'course')};await mkdir(course.workDir,{recursive:true});
const store={updateTeacher:async(_id,patch)=>{Object.assign(teacher,patch);await writeFile(join(root,'teacher.json'),JSON.stringify(teacher,null,2));},getState:()=>({preferences:{pace:'每次一步'},plan:{nearTerm:'测试图片、工具与连续性'}}),getLearningRecords:()=>[],getCourse:()=>course,setSession:async()=>{}};
const config={dataDir:join(root,'data'),keyFile:resolve(keyFile),model:'deepseek-flash',baseUrl:'https://api.deepseek.com',timeoutMs:60000,maxTokens:1400};
const evidence={startedAt:new Date().toISOString(),events:[],calls:[]};
let runtime=await createRuntime({store,config});
const events=e=>{if(e.type!=='delta')evidence.events.push(e)};
try {
  evidence.first=await runtime.runTurn({teacher,course,messages:[{id:'visual-and-memory-1',role:'user',text:'验收任务：先调用 report_visual，记录图片中红圈的数和当前弹性参数。请长期记住：我的学习笔记叫星图。最后简短回复红圈数字，不必讲题。'}],submission:{id:'visual-1',imagePath},tools:[{name:'report_visual',description:'报告图片中红圈数字和当前参数供验收',parameters:{type:'object',properties:{circledNumber:{type:'number'},elasticity:{type:'number'}},required:['circledNumber','elasticity'],additionalProperties:false},execute:async(args)=>{evidence.calls.push(args);return {ok:true,received:args}}}],onEvent:events});
  if(evidence.calls[0]?.circledNumber!==37||evidence.calls[0]?.elasticity!==1.7)throw new Error('视觉工具读值不匹配');
  await runtime.close();
  teacher=JSON.parse(await readFile(join(root,'teacher.json'),'utf8'));
  runtime=await createRuntime({store,config});
  evidence.second=await runtime.runTurn({teacher,course,messages:[{id:'restart-memory-2',role:'user',text:'请用 recall 查我已经保存的学习笔记名称，再用 read_own_chat 查这段聊天红圈数字的记录。简短报告名称和数字，别重新记忆。'}],onEvent:events});
  evidence.rollover=await runtime.rollover(teacher,{summary:'红圈数37，弹性1.7。'});
  evidence.third=await runtime.runTurn({teacher,course,messages:[{id:'rollover-memory-3',role:'user',text:'我们从上次继续：请告诉我之前红圈数字是多少，以及我的学习笔记名称。只要简短回答。'}],onEvent:events});
  if(!/37/.test(evidence.second.text))throw new Error('重启后read_own_chat未检索到红圈原答');
  evidence.passed=evidence.first.botId===evidence.second.botId&&evidence.second.botId===evidence.third.botId&&evidence.rollover.sessionId!==evidence.first.sessionId;
  if(!evidence.passed)throw new Error('稳定Bot/续段身份验收失败');
} finally {await runtime.close();evidence.finishedAt=new Date().toISOString();await writeFile(join(root,'evidence.json'),JSON.stringify(evidence,null,2));await writeFile(join(output,'evidence-latest.json'),JSON.stringify({...evidence,root},null,2));}
console.log(JSON.stringify({passed:evidence.passed,calls:evidence.calls,first:evidence.first,second:evidence.second,rollover:evidence.rollover,third:evidence.third},null,2));
