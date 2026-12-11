import { randomUUID } from 'node:crypto';
import {publishedLearningRecord} from './learning.mjs';

export const planResource = 'study-plan';
export const planAddress = '/#files/advisor/' + planResource;
export const isPlanResource = value => value === planResource;

const problem = (message, status=400) => Object.assign(new Error(message), {status});
const dateOnly = value => typeof value==='string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(value + 'T12:00:00Z').toJSON()?.startsWith(value);
function normalizeItems(items, courses, previous = [], {matchByTitle=true} = {}) {
  if (!Array.isArray(items)) throw problem('待办需要是一组任务。');
  const used = new Set(), byId=new Map(previous.map(item=>[item.id,item]));
  const coursesById=new Map(courses.map(c=>[c.id,c])), byName=new Map(courses.map(c=>[c.name,c]));
  return items.map(value => {
    const patch = typeof value === 'string' ? {title:value} : value || {};
    const title = typeof patch.title==='string' ? patch.title.trim() : '';
    const original = patch.id ? byId.get(patch.id) : matchByTitle && previous.find(item => !used.has(item.id) &&
      item.title === title && (!patch.courseId || patch.courseId === item.courseId));
    const id = String(patch.id || original?.id || randomUUID());
    if (used.has(id)) throw problem('有两项待办使用了同一个编号。');
    used.add(id);
    const raw = {...original, ...patch};
    const courseName = patch.courseName;
    const courseId = patch.courseId ?? (courseName === undefined ? raw.courseId : undefined);
    const course = courseId !== undefined ? coursesById.get(courseId) : byName.get(courseName);
    if (patch.courseId && !course) throw problem('没有找到这门课。');
    const date = patch.dueDate ?? original?.dueDate ?? '';
    for (const key of ['scheduledDate','dueDate']) {
      if (Object.hasOwn(patch,key) && patch[key]!=='' && !dateOnly(patch[key])) throw problem('请为' + (key==='dueDate'?'截止日':'计划日') + '填写真实日期（YYYY-MM-DD）。');
    }
    if (Object.hasOwn(patch,'dateLabel') && typeof patch.dateLabel!=='string') throw problem('请用文字保留约定的时间。');
    if (Object.hasOwn(patch,'title') && (typeof patch.title!=='string' || !patch.title.trim())) throw problem('请填写任务内容。');
    if (Object.hasOwn(patch,'duration') && patch.duration!==original?.duration && patch.duration!=null && !(Number.isFinite(patch.duration) && patch.duration>0)) throw problem('预计用时应为正数。');
    if (Object.hasOwn(patch,'done') && typeof patch.done!=='boolean') throw problem('完成状态应为布尔值。');
    const result = {...raw, id, title:title || original?.title || '', courseId:course?.id || '',
      dueDate:dateOnly(date) ? date : '', dateLabel:raw.dateLabel || (date && !dateOnly(date) ? String(date) : ''),
      parentId:raw.parentId || '', done:raw.done ?? false};
    const label = courseName || raw.courseLabel;
    delete result.courseName;
    result.courseLabel = course ? '' : label || '';
    return result;
  });
}

function checkHierarchy(items) {
  const tree = new Map(items.map(t => [t.id,t.parentId]));
  for (const task of items) {
    const seen = new Set([task.id]);
    for (let parent = task.parentId; parent; parent = tree.get(parent)) {
      if (!tree.has(parent) || seen.has(parent)) throw problem('上级待办已不存在，或形成了循环。');
      seen.add(parent);
    }
  }
}

export function revisePlan(draft, patch, {mergeItems=false,operationId}={}) {
  const {expectedUpdatedAt,removeIds=[],move,items}=patch;
  const receipt=operationId && 'plan:'+operationId;
  if (receipt && Object.hasOwn(draft.operations || {},receipt)) return draft.plan;
  if (expectedUpdatedAt && expectedUpdatedAt!==draft.plan.updatedAt) throw problem('学习安排已更新，请重读当前安排后再保存。',409);
  if (!Array.isArray(removeIds) || !removeIds.every(id=>typeof id==='string')) throw problem('请使用要移除任务的编号。');
  const next={...draft.plan,items:[...draft.plan.items]};
  if (items!==undefined) {
    const updates=normalizeItems(items,draft.courses,draft.plan.items,{matchByTitle:!mergeItems});
    if (mergeItems) {
      const byId=new Map(draft.plan.items.map(t=>[t.id,t]));
      for (const item of updates) byId.set(item.id,item);
      next.items=[...byId.values()];
    } else next.items=updates;
  }
  if (removeIds.length) {
    const removed=new Set(removeIds),parents=new Map(next.items.map(t=>[t.id,t.parentId]));
    if (removeIds.some(id=>!parents.has(id))) throw problem('要移除的任务已不存在，请重读安排。',409);
    checkHierarchy(next.items);
    // Promote surviving children at their former branch's position in the visible outline.
    next.items=Array.from(outlineRows(next.items),row=>row.item).filter(t=>!removed.has(t.id)).map(t=>{
      let parent=t.parentId;
      while(removed.has(parent))parent=parents.get(parent);
      return parent===t.parentId?t:{...t,parentId:parent};
    });
  }
  if (move !== undefined) next.items=moveInOutline(next.items,move);
  const previous=new Map(draft.plan.items.map(item=>[item.id,item]));
  for (const row of next.items) {
    const basis=row.learningBasis, former=previous.get(row.id);
    if (basis===undefined || former===row) continue;
    if (basis===null) {delete row.learningBasis;continue;}
    if (basis?.courseId!==row.courseId || !basis.recordId || !basis.revision)
      throw problem('学习安排的依据需要来自同一门课。');
    const unchanged=former?.courseId===row.courseId && JSON.stringify(former.learningBasis)===JSON.stringify(basis);
    if (unchanged) continue;
    const course=draft.courses.find(course=>course.id===row.courseId);
    const record=course && publishedLearningRecord(draft,course,basis.recordId);
    if (!record || record.revision!==basis.revision) throw problem('学习记录的依据已更改，请重新读取该条学习记录。',409);
    row.learningBasis={courseId:row.courseId,recordId:record.id,revision:record.revision};
  }
  if (next.items.some(t=>!t.title))throw problem('每项任务都需要写明内容。');
  checkHierarchy(next.items);
  if (receipt) (draft.operations ||= {})[receipt]={at:new Date().toISOString()};
  if (JSON.stringify(next)===JSON.stringify(draft.plan))return draft.plan;
  next.updatedAt=new Date(Math.max(Date.now(),(Date.parse(draft.plan.updatedAt)||0)+1)).toISOString();
  draft.plan=next;
  return next;
}

// Sibling order comes from the array. Children travel through their existing parent IDs.
function moveInOutline(items,move) {
  if (!move || typeof move.id!=='string') throw problem('请选择要移动的条目。');
  const item=items.find(t=>t.id===move.id);
  if (!item) throw problem('条目已移除，请重读清单。',409);
  if (move.beforeId===item.id) throw problem('请选择其他条目作为移动位置。');
  const anchor=move.beforeId && items.find(t=>t.id===move.beforeId);
  if (move.beforeId && !anchor) throw problem('放置位置已移除，请重读清单。',409);
  const parentId=move.parentId ?? (anchor ? anchor.parentId : item.parentId);
  if (anchor && parentId!==anchor.parentId) throw problem('放置位置应在指定的同一层。');
  const siblings=items.filter(t=>t.parentId===parentId && t.id!==item.id);
  const before=siblings.findIndex(t=>t.id===move.beforeId);
  // A no-op should not change the plan version even if rows of other branches are interleaved.
  const targetIndex=anchor ? before : siblings.length;
  if (parentId===item.parentId && items.filter(t=>t.parentId===parentId).indexOf(item)===targetIndex) return items;
  const result=items.filter(t=>t.id!==item.id);
  const index=anchor ? result.indexOf(anchor) : siblings.length ? result.indexOf(siblings.at(-1))+1 : result.length;
  result.splice(index,0,{...item,parentId});
  return result;
}

export function reviseTask(draft,{action,task={},expectedUpdatedAt,operationId}) {
  const options={mergeItems:true,operationId};
  if(operationId && Object.hasOwn(draft.operations||{},'plan:'+operationId))return draft.plan;
  const row=draft.plan.items.find(t=>t.id===task.id);
  if(action!=='add' && !row)throw problem('没有找到这项任务。',404);
  if(action==='remove')return revisePlan(draft,{removeIds:[row.id],expectedUpdatedAt},options);
  if(action==='move')return revisePlan(draft,{move:task,expectedUpdatedAt},options);
  if(action==='toggle')return revisePlan(draft,{items:[{id:row.id,done:task.done}],expectedUpdatedAt},options);
  if(!['add','edit'].includes(action))throw problem('未知的任务操作。');
  if(typeof task.title!=='string'||!task.title.trim())throw problem('请填写任务内容。');
  if(action==='add' && row)throw problem('该任务编号已被使用。',409);
  return revisePlan(draft,{items:[{...task,id:task.id||randomUUID()}],expectedUpdatedAt},options);
}

export function activityByDay({messages,runs,groups=[]}) {
  const days={}, measured=new Set();
  const groupIds=new Set(groups.map(group=>group.id));
  const messagesByTeacher=Object.fromEntries(Object.entries(messages).map(([id,history])=>
    [id,new Map(history.map(message=>[message.id,message]))]));
  const replies=new Set();
  for(const [teacherId,history] of Object.entries(messages)){
    for(const reply of history){
      if(reply.role==='assistant' && reply.status==='complete' && reply.text?.trim() && !reply.continuationOf)
        replies.add(teacherId+'\0'+reply.runId+'\0'+(groupIds.has(teacherId)?'':reply.id));
    }
  }
  for(const run of Object.values(runs)){
    if(run.status!=='complete'||run.delegation||run.continuation||run.origin)continue;
    const id=run.teacherId, item=messagesByTeacher[id]?.get(run.userMessageId);
    if(!['user','student'].includes(item?.role) || item.source && item.source.kind!=='user')continue;
    const key=id+'\0'+item.id;
    if(measured.has(key)||!replies.has(id+'\0'+run.id+'\0'+(groupIds.has(id)?'':run.assistantMessageId)))continue;
    const date=new Date(item.createdAt);
    if(!Number.isFinite(date.valueOf()))continue;
    const day=[date.getFullYear(),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0')].join('-');
    measured.add(key);
    const counts=days[day] ||= {};
    counts[id]=(counts[id]||0)+1;
  }
  return days;
}

export function* outlineRows(items=[]) {
  const children=Map.groupBy(items,t=>t.parentId || '');
  const pending=(children.get('') || []).map(item=>({item,depth:0})).reverse();
  while (pending.length) {
    const row=pending.pop();
    yield row;
    const branch=children.get(row.item.id) || [];
    for (let i=branch.length-1;i>=0;i--) pending.push({item:branch[i],depth:row.depth+1});
  }
}

export function planTimeText(item) {
  return [item.dateLabel,item.scheduledDate && '计划 '+item.scheduledDate,item.dueDate && '截止 '+item.dueDate].filter(Boolean).join(' · ');
}

export function planMarkdown(plan,courses) {
  const lines=['# 学习安排',''];
  for (const {item,depth} of outlineRows(plan.items)) {
    const meta=[planTimeText(item),courses.find(c=>c.id===item.courseId)?.name || item.courseLabel,item.duration && item.duration+' 分钟'].filter(Boolean).join(' · ');
    const indent='  '.repeat(depth);
    const title=item.title.replaceAll('\n','\n'+indent+'  ');
    const basis=item.learningBasis;
    const link=basis?.courseId && basis?.recordId
      ? ' [查看安排依据](/#records/'+encodeURIComponent(basis.courseId)+'/'+encodeURIComponent(basis.recordId)+')' : '';
    lines.push(indent + '- [' + (item.done?'x':' ') + '] ' + title + (meta?'（'+meta+'）':'')+link);
  }
  return lines.filter(v=>typeof v==='string').join('\n')+'\n';
}
