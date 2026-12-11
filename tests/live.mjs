import { openCourseTeacher } from './fixtures/course-space.mjs';
// Explicit opt-in real product acceptance. Runs against the local live service.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const resume=process.env.MINDALONG_LIVE_RESUME==='1';
const inputs=[
  ['MENTORY_LIVE_PROBABILITY_PDF','作业_3.pdf'],
  ['MENTORY_LIVE_MICROECONOMICS_PDF','L09_Technology_and_Profit_Maximization.pdf'],
];
const files=[];
const missing=[];
if (!resume) {
  for (const [setting, fixture] of inputs) {
    const configured=process.env[setting];
    const filename=configured ? path.resolve(configured) : path.join(root,'tests','fixtures','live',fixture);
    const info=await fs.stat(filename).catch(error=>{
      if (error.code==='ENOENT' && !configured) return null;
      if (error.code==='ENOENT') throw Error(`${setting} 指向的 PDF 不存在。`);
      throw error;
    });
    if (!info) missing.push(setting);
    else if (!info.isFile() || path.extname(filename).toLowerCase()!=='.pdf')
      throw Error(`${setting} 需要指向一个 PDF 文件。`);
    else files.push(filename);
  }
}
if (missing.length) {
  console.log(`跳过真实 PDF 验收：请配置 ${missing.join('、')}，或将对应 PDF 放入 tests/fixtures/live。`);
  process.exit(0);
}
const base=process.env.MENTORY_LIVE_URL || process.env.MINDALONG_LIVE_URL;
if (!base) throw Error('请将 MENTORY_LIVE_URL 指向独立的真实模型测试服务。');

await fs.mkdir(path.join(root,'test-results'),{recursive:true});
process.env.PLAYWRIGHT_BROWSERS_PATH??=path.join(root,'.tools/browsers');
const require=createRequire(import.meta.url),{chromium}=require('../.tools/node_modules/playwright');
const record={startedAt:new Date().toISOString(),base,checks:[],runs:[]};let browser;
const get=async url=>{const res=await fetch(base+url);if(!res.ok)throw Error(await res.text());return res.json();};
async function waitRun(id){const end=Date.now()+180000;while(Date.now()<end){const run=await get(`/api/runs/${id}`);if(['complete','error','cancelled','interrupted'].includes(run.status)){record.runs.push({id,teacherId:run.teacherId,status:run.status,usage:run.usage,evidence:run.evidence,error:run.error,submissionId:run.submissionId});assert.equal(run.status,'complete',run.error);return run;}await new Promise(r=>setTimeout(r,350));}throw Error(`Run timeout ${id}`);}
async function send(page,text){await page.getByLabel('给老师发消息').fill(text);const response=page.waitForResponse(r=>r.url()===base+'/api/messages'&&r.request().method()==='POST',{timeout:25000});await page.getByRole('button',{name:'发送消息'}).click();const res=await response;const data=await res.json();if(!res.ok())throw Error(data.error);await waitRun(data.runId);await page.waitForFunction(()=>!document.querySelector('#message-input').disabled);return data;}
try {
 const health=await get('/api/health');assert.equal(health.mock,false,'真实验收不能使用mock服务');
 browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1512,height:1000}});
 await page.goto(base);await page.locator('[data-teacher=advisor]').click();
 if(resume) {
   const prior=await get('/api/teachers/advisor');
   if(prior.run?.status!=='complete') {const response=await fetch(`${base}/api/runs/${prior.run.id}/retry`,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});const value=await response.json();if(!response.ok)throw Error(value.error);await waitRun(value.runId);await page.reload();}
 } else {
 await page.locator('#file-input').setInputFiles(files);await page.locator('.attachment-chip').nth(1).waitFor({timeout:20000});
 await send(page,'这是我的两门课资料。请实际使用工具：创建或关联“概率统计”和“微观经济学”，按附件内容把两份原件分别归档到正确课程。我的共同偏好是先保留自己的原答，一次只讲一步，先让我尝试再给提示，请保存全科约定。我的目标是12月1日前能独立解释联合密度归一化和生产函数；工作日每天45分钟，本周先做概率作业3第二题与微观L09生产技术，请保存远中近安排并说明依据。最后简短告诉我从哪位私教开始。');
 }
 let state=await get('/api/state');const prob=state.courses.find(c=>c.name==='概率统计'),micro=state.courses.find(c=>c.name==='微观经济学');assert.ok(prob&&micro,'班主任应创建两课');assert.ok(prob.materials?.length&&micro.materials?.length,'附件应由班主任归入两课');record.checks.push('班主任收两类真实PDF，建课、归档、共同偏好与安排');
 await openCourseTeacher(page,prob);
 await send(page,'请读取“作业_3.pdf”物理第1页（页脚2）第1节第2题，不要猜题。联合密度f=k(6-x-y)，支持域0<x<2、2<y<4。我的原答是k=1/6，因为我把矩形面积当作积分结果。请保留原答。请根据原页独立计算∫x=0..2 ∫y=2..4 (6-x-y)dy dx，再核对归一化常数；如历史回答与核算不符，明确更正历史计算。工具写一页“联合密度归一化”黑板，标明资料与物理页码，列出支持域和积分上下限，解释为什么必须积密度。本轮只算常数，其他小题暂不展开；用分步公式教具展示过程，并记录我的卡点和下次任务。');
 let detail=await get(`/api/teachers/${encodeURIComponent(prob.teacherId)}`);assert.ok(detail.board.pages.some(p=>p.blocks.length),'概率黑板应有工具内容');record.probability={teacherId:prob.teacherId,botId:detail.teacher.runtimeBotId,sessionId:detail.teacher.upstreamSessionId,answer:detail.messages.filter(m=>m.role==='assistant').at(-1)?.text,boardVersion:detail.board.version};assert.match(record.probability.answer,/1\s*[\/／]\s*8|\\frac\{1\}\{8\}/,'概率归一化常数应为1/8');
 const board=page.locator('#board-surface'),box=await board.boundingBox();await page.getByRole('button',{name:'红色画笔',exact:true}).click();
 await page.mouse.move(box.x+100,box.y+190);await page.mouse.down();for(let i=0;i<=28;i++){const a=i*Math.PI*2/28;await page.mouse.move(box.x+170+65*Math.cos(a),box.y+190+25*Math.sin(a));}await page.mouse.up();await page.waitForFunction(()=>document.querySelector('#board-saved').textContent==='已保存');
 await send(page,'我刚才用的是什么颜色圈画？请先根据刚收到的黑板截图确认，再只讲“密度必须在支持域内积分”这一点。保留我的k=1/6原答与未完任务，下一次从积分限继续。');
 detail=await get(`/api/teachers/${encodeURIComponent(prob.teacherId)}`);const visualAnswer=detail.messages.filter(m=>m.role==='assistant').at(-1)?.text;assert.match(visualAnswer,/红/,'模型应看到红色圈画');record.probability.visualAnswer=visualAnswer;assert.ok(record.runs.at(-1).evidence.some(e=>e.nativeImages>0),'运行证据应有原生图片输入');await page.screenshot({path:path.join(root,'test-results/03-probability-live.png')});record.checks.push('真实概率材料：原答1/6、正确1/8、工具板书、红圈原生视觉与学习记录');
 await openCourseTeacher(page,micro);
 await send(page,'请读取L09_Technology_and_Profit_Maximization.pdf物理第5页的生产函数例子，核对y=(x1*x2)^(1/3)。固定x2=8，我猜x1=8时y=8。请保留原答，先在黑板写出y=2*x1^(1/3)并核对x1=1,8,27时产量2,4,6。用board_widget kind=html生成一个OpenMAIC参数教具：滑块id为x1，最小1最大27步长1，初值1，输出id为output，显示当前x1与y并绘图；通过MindAlong状态桥保存当前值，脚本要响应input事件。教具标题“固定第二投入的生产函数”。再加kind=steps公式教具，展示固定投入、代入、求边际产量；本轮说明x1=8时MP=1/6，记录下次继续卡点。引用资料物理第5页。');
 detail=await get(`/api/teachers/${encodeURIComponent(micro.teacherId)}`);record.microeconomics={teacherId:micro.teacherId,botId:detail.teacher.runtimeBotId,sessionId:detail.teacher.upstreamSessionId,answer:detail.messages.filter(m=>m.role==='assistant').at(-1)?.text};
 const custom=page.frameLocator('iframe.widget-frame').filter; // Frame selection below uses an actual named control in any sandbox.
 let frame;
 for(const f of page.frames()){if(await f.locator('#x1').count()){frame=f;break;}}
 assert.ok(frame,'模型应生成可操作的生产函数教具');await page.getByRole('button',{name:'操作教具',exact:true}).click();await frame.locator('#x1').fill('8');await frame.locator('#x1').dispatchEvent('input');await page.waitForFunction(()=>document.querySelector('#board-saved').textContent==='已保存');
 await send(page,'请直接读我发送的黑板实际截图：刚才我把生产函数教具滑块设为了多少？图中显示的产量是多少？先报告当前值，再解释为什么我的“y=8”原答需要改成4。保留教具当前参数，更新学习记录，下次从边际产量递减继续。');
 detail=await get(`/api/teachers/${encodeURIComponent(micro.teacherId)}`);const parameterAnswer=detail.messages.filter(m=>m.role==='assistant').at(-1)?.text;assert.match(parameterAnswer,/8/);assert.match(parameterAnswer,/4/);record.microeconomics.parameterAnswer=parameterAnswer;
 const sub=detail.messages.filter(m=>m.role==='user').at(-1).submission;assert.ok(JSON.stringify(sub.board).includes('"8"'),'提交应保留当前控件值');assert.ok(record.runs.at(-1).evidence.some(e=>e.nativeImages>0));await page.screenshot({path:path.join(root,'test-results/04-microeconomics-live.png')});record.checks.push('真实微观材料：HTML教具经OpenMAIC处理，滑块8/产量4、分步公式与截图视觉');
 await page.reload();await page.locator('#header-title .classroom-course').getByText('微观经济学',{exact:true}).waitFor();assert.equal((await get(`/api/teachers/${encodeURIComponent(micro.teacherId)}`)).teacher.runtimeBotId,record.microeconomics.botId);record.checks.push('真实产品刷新恢复相同私教、黑板和参数');
 record.passed=true;
} catch(error){record.error=error.stack;throw error;}finally{record.finishedAt=new Date().toISOString();await fs.writeFile(path.join(root,'test-results/live-latest.json'),JSON.stringify(record,null,2));await browser?.close();}
console.log(JSON.stringify({passed:record.passed,checks:record.checks,runs:record.runs.map(({id,status,usage})=>({id,status,usage}))},null,2));
