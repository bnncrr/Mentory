import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { lessons } from '../docs/examples/showcase/lessons.mjs';

export const semesterPlanRevision = 'showcase-semester-plan-1';

export function showcaseSemesterItems(report) {
  const starts=report.anchor;
  if(!/^\d{4}-\d{2}-\d{2}$/.test(starts)||new Date(starts+'T12:00:00Z').toJSON()?.slice(0,10)!==starts)throw Error('展示清单缺少真实起始日期。');
  const january=Number(starts.slice(0,4))+(starts.slice(5,7)==='01'?0:1);
  const idFor=key=>report.courses.find(row=>row.key===key).courseId;
  return [
    {id:'showcase-finals',title:'准备期末复习，把四门课中反复出错的判断讲清楚',dateLabel:'示范 · '+january+' 年 1 月'},
    {id:'showcase-finals-probability',parentId:'showcase-finals',courseId:idFor('probability'),title:'重做课堂抽球题，解释条件改变后分母为什么变了',dateLabel:'示范 · 第一轮复习'},
    {id:'showcase-finals-micro',parentId:'showcase-finals',courseId:idFor('micro'),title:'换一组工资和租金，画出最省钱的投入组合',dateLabel:'示范 · 第一轮复习'},
    {id:'showcase-winter',title:'寒假做一份可以重读的课堂例题集',dateLabel:'示范 · 寒假'},
    {id:'showcase-winter-accounting',parentId:'showcase-winter',courseId:idFor('accounting'),title:'用课堂赊销例子做两期报表，标出现金与利润分开的那一步',dateLabel:'示范 · 寒假'},
    {id:'showcase-winter-ode',parentId:'showcase-winter',courseId:idFor('ode'),title:'给中心和焦点各画一条轨道，用一圈后的半径写图注',dateLabel:'示范 · 寒假'},
  ];
}

// One optimistic write through the running application's normal plan endpoint.
// The receipt also covers a later rerun after a student has removed an example.
export async function extendShowcasePlan(url,dataDir) {
  const base=new URL(url);
  if(base.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(base.hostname))throw Error('更新展示安排需要本机 Mentory 地址。');
  const directory=await fs.realpath(dataDir);
  const report=JSON.parse(await fs.readFile(path.join(directory,'showcase.json'),'utf8'));
  const request=async(route,options)=>{
    const response=await fetch(new URL(route,base),{redirect:'error',...options});
    if(!response.ok)throw Error('Mentory 返回 '+response.status+'：'+(await response.text()).slice(0,200));
    return response.json();
  };
  const health=await request('/api/health');
  if(health.appId!=='mentory')throw Error('此地址没有返回 Mentory 应用标识。');
  const state=await request('/api/state');
  const advisor=state.teachers.find(t=>t.id==='advisor');
  if(!state.workspace?.showcase || !state.workspace.id || !advisor || await fs.realpath(advisor.workDir)!==path.join(directory,'headteacher'))
    throw Error('当前服务与指定展示工作区不符。');
  if(!Array.isArray(report.courses)||report.courses.length!==lessons.length)throw Error('展示清单缺少四科课堂。');
  for(const lesson of lessons){
    const row=report.courses.find(c=>c.key===lesson.key && c.name===lesson.name);
    const course=state.courses.find(c=>c.id===row?.courseId && c.name===lesson.name && c.teacherId===row.teacherId);
    if(!course?.materials.some(m=>m.name==='课堂题面.md' && m.description==='示范课堂自编题面'))throw Error('展示清单与原课程题面不符：'+lesson.name);
  }
  if(report.semesterPlanRevision===semesterPlanRevision)return {added:0};
  const examples=showcaseSemesterItems(report);
  const missing=examples.filter(row=>!state.plan.items.some(previous=>previous.id===row.id));
  const plan=await request('/api/plan',{method:'POST',headers:{'Content-Type':'application/json','x-mentory-workspace':state.workspace.id},body:JSON.stringify({
    items:[...state.plan.items,...missing.map(item=>({...item,showcaseOnly:true}))],expectedUpdatedAt:state.plan.updatedAt,operationId:semesterPlanRevision,
  })});
  return {added:missing.filter(row=>plan.items.some(item=>item.id===row.id)).length};
}

if(process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url) {
  const {values}=parseArgs({options:{url:{type:'string'},workspace:{type:'string'}}});
  if(!values.url||!values.workspace)throw Error('请指定 --url 本机服务地址和 --workspace 已有展示工作区路径。');
  console.log(JSON.stringify(await extendShowcasePlan(values.url,values.workspace)));
}
