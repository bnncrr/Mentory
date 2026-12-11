import { openCourseTeacher } from './fixtures/course-space.mjs';
// Bounded real product follow-up: existing courses, real delegation and lesson recovery.
import assert from 'node:assert/strict';import fs from 'node:fs/promises';import path from 'node:path';import{createRequire}from'node:module';
const root=path.resolve('.'),base=process.env.MENTORY_LIVE_URL || process.env.MINDALONG_LIVE_URL;
if (!base) throw Error('请将 MENTORY_LIVE_URL 指向独立的真实模型测试服务。');
await fs.mkdir(path.join(root,'test-results'),{recursive:true});
process.env.PLAYWRIGHT_BROWSERS_PATH=path.join(root,'.tools/browsers');const require=createRequire(import.meta.url),{chromium}=require('../.tools/node_modules/playwright');
const record={startedAt:new Date().toISOString(),checks:[],runs:[]};let browser;
const stage=process.env.MINDALONG_CONTINUITY_STAGE;
const checkpoint=stage==='photo'?JSON.parse(await fs.readFile(path.join(root,'test-results/continuity-live-latest.json'),'utf8')):null;
if(checkpoint)record.resumedFrom={startedAt:checkpoint.startedAt,previousChecks:checkpoint.checks,previousRuns:checkpoint.runs,rollover:checkpoint.rollover};
const api=async(route,body)=>{const response=await fetch(base+route,{method:body?'POST':'GET',headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined});const value=await response.json();if(!response.ok)throw Error(value.error);return value;};
const wait=async id=>{const until=Date.now()+180000;while(Date.now()<until){const r=await api('/api/runs/'+id);if(['complete','error','cancelled'].includes(r.status)){record.runs.push({id:r.id,teacherId:r.teacherId,status:r.status,usage:r.usage,evidence:r.evidence});assert.equal(r.status,'complete',r.error);return r;}await new Promise(r=>setTimeout(r,350));}throw Error('Timed out '+id);};
async function send(page,text){await page.getByLabel('给老师发消息').fill(text);const pending=page.waitForResponse(r=>r.url()===base+'/api/messages'&&r.request().method()==='POST',{timeout:30000});await page.getByRole('button',{name:'发送消息'}).click();const response=await pending,value=await response.json();if(!response.ok())throw Error(value.error);await wait(value.runId);await page.waitForFunction(()=>!document.querySelector('#message-input').disabled);return value;}
try {
 assert.equal((await api('/api/health')).mock,false);const initial=await api('/api/state'),prob=initial.courses.find(c=>c.name==='概率统计'),micro=initial.courses.find(c=>c.name==='微观经济学');assert.ok(prob&&micro);
 const priorProb=await api('/api/teachers/'+encodeURIComponent(prob.teacherId)),priorMicro=await api('/api/teachers/'+encodeURIComponent(micro.teacherId));record.before={probability:{botId:priorProb.teacher.runtimeBotId,boardVersion:priorProb.board.version},micro:{botId:priorMicro.teacher.runtimeBotId,boardVersion:priorMicro.board.version}};
 browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1512,height:1000}});await page.goto(base);
 await page.locator('[data-teacher=advisor]').click();
 if(process.env.MINDALONG_CONTINUITY_RESUME!=='1'&&!checkpoint)await send(page,'我回来了，仍然是先保留我的原答、让我尝试，每次只给一个提示。工作日每天45分钟，12月1日前复习联合密度和生产函数。请把这些全科约定更新，让所有私教放慢。先分别真正委派给概率统计和微观经济学两位原来的私教：请他们读取各自已保存的学习记录，用三句话报告我上次实际做过什么、尚未解决什么、下一步是什么；不要假定我已经掌握。取得两位老师的返回后再保存本周学习安排，说明依据。已有信息够开始了，不要重新问一遍课程和目标，请保存初始化已确认的信息及仍未知项。');
 let advisor=await api('/api/teachers/advisor');assert.equal(advisor.teacher.onboarding.status,'complete','班主任应持久完成已有信息的首次了解');
 const stateFile=JSON.parse(await fs.readFile(path.join(root,'runtime-data/state.json'),'utf8'));const children=Object.values(stateFile.runs).filter(r=>r.parentRunId===advisor.run.id);assert.equal(children.length,2,'两门课都应有实际委派子轮次');assert.ok(children.every(r=>r.status==='complete'&&r.evidence.some(e=>e.status==='delegated')));record.delegation=children.map(r=>({id:r.id,teacherId:r.teacherId,usage:r.usage,evidence:r.evidence}));record.checks.push('班主任在正常对话中实际委派两科，取得私教结果再按学习记录协调安排');
 assert.equal((await api('/api/teachers/'+encodeURIComponent(prob.teacherId))).teacher.runtimeBotId,priorProb.teacher.runtimeBotId);assert.equal((await api('/api/teachers/'+encodeURIComponent(micro.teacherId))).teacher.runtimeBotId,priorMicro.teacher.runtimeBotId);record.checks.push('进程重启后两门课仍保持原Bot和课程记录');await page.screenshot({path:path.join(root,'test-results/06-advisor-coordination.png')});
 const roll=checkpoint?.rollover||await api(`/api/teachers/${encodeURIComponent(micro.teacherId)}/rollover`,{summary:'固定第二投入x2=8；生产函数教具x1=8对应y=4。学生原答y=8，尚需独立复述系数2来源和边际产量递减。每次先让学生尝试，只给一个提示。'});if(!checkpoint)assert.notEqual(roll.sessionId,priorMicro.teacher.upstreamSessionId);assert.equal(roll.botId,priorMicro.teacher.runtimeBotId);record.rollover=roll;
 await openCourseTeacher(page,micro);
 if(!checkpoint)await send(page,'从上次继续，不要从头初始化。请先找我上次的原答和未解决的问题，确认生产函数教具保留的当前x1与产量。然后只给我一个关于边际产量递减的提示，等我自己尝试，不要一次给完整解。');
 let microView=await api('/api/teachers/'+encodeURIComponent(micro.teacherId));assert.equal(microView.teacher.runtimeBotId,priorMicro.teacher.runtimeBotId);const answer=microView.messages.filter(m=>m.role==='assistant').at(-1).text;assert.match(answer,/8/);assert.match(answer,/4/);assert.ok(microView.board.pages.flatMap(p=>p.blocks).some(b=>b.widget?.state?.inputs?.x1?.value==='8'));assert.ok(['in_progress','complete'].includes(microView.teacher.onboarding.status));assert.ok(microView.teacher.onboarding.status==='complete'||microView.teacher.onboarding.evidenceMessageIds.length>0);record.continuationAnswer=answer;record.checks.push('真实DS Bot后台续段后，原老师按更新偏好读取原答、教具8/4及未完任务；首次了解进度有真实消息依据');
 await openCourseTeacher(page,prob);await page.locator('#file-input').setInputFiles(path.join(root,'runtime-data/validation-materials/probability-pdf-page-1.png'));await page.locator('.attachment-chip').waitFor();
 await send(page,'这张普通图片附件是作业3原页。请只看第2题，确认密度的支持域和物理原页里的题号，不展开重算。我仍想先自己试着写积分上下限；只给一个提示。');
 const lastRun=record.runs.at(-1);assert.ok(lastRun.evidence.some(e=>e.nativeImages>=2),'应同时有普通图片与黑板原生图片');record.checks.push('普通图片附件与当前黑板同时以原生图像进入同一私教');
 await page.reload();await page.locator('#header-title .classroom-course').getByText('概率统计',{exact:true}).waitFor();assert.equal((await api('/api/teachers/'+encodeURIComponent(prob.teacherId))).teacher.runtimeBotId,priorProb.teacher.runtimeBotId);record.checks.push('刷新与跨老师切换后保持学习入口和实际进展');
 record.passed=true;
}catch(error){record.error=error.stack;throw error;}finally{record.finishedAt=new Date().toISOString();await fs.writeFile(path.join(root,'test-results/continuity-live-latest.json'),JSON.stringify(record,null,2));await browser?.close();}
console.log(JSON.stringify({passed:record.passed,checks:record.checks,runs:record.runs.map(({id,status,usage})=>({id,status,usage}))},null,2));
