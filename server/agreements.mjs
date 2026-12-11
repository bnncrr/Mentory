import { courseProgress, courseRecords } from './learning.mjs';
import { outlineRows, planTimeText } from './planning.mjs';
export function agreementSections({global: globalText, course: courseText}, limit) {
  const forPrompt = text => {
    if (!limit || text.length <= limit) return text;
    const half = Math.floor(limit / 2);
    return text.slice(0,half) + '\n\n（中间部分可用 read_agreement 读取全文）\n\n' + text.slice(-half);
  };
  return [
    '### 全局学习约定\n\n' + (globalText ? forPrompt(globalText) : '学生还没有填写全局约定。'),
    courseText !== undefined && '### 本课学习约定\n\n' + (courseText ? forPrompt(courseText) : '沿用全局约定。'),
  ].filter(Boolean).join('\n\n');
}

function excerpt(value, limit) {
  return value.length > limit ? value.slice(0, limit) + '…' : value;
}

function planText(value) {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) return value.map(planText).filter(Boolean).join('\n');
  return value?.title || value?.text || value?.task || '';
}

function activeTasks(plan, course, courses) {
  const tasks = Array.isArray(plan?.items) ? plan.items : [];
  const byId = new Map(tasks.filter(item => item?.id).map(item => [item.id, item]));
  const lines = [];
  const visibleDepth = new Map();
  for (const {item} of outlineRows(tasks)) {
    if (!item || item.done || item.completed || !planText(item)) continue;
    const ancestors = [];
    const seen = new Set();
    for (let node = item; node && !seen.has(node); node = byId.get(node.parentId)) {
      ancestors.push(node);
      seen.add(node);
    }
    const owner = ancestors.find(node => node.courseId || node.courseName || node.course || node.courseLabel);
    if (owner && ![owner.courseId, owner.courseName, owner.course, owner.courseLabel].some(value => value === course.id || value === course.name)) continue;
    const title = planText(item);
    if (!owner && !title.includes(course.name) && courses.some(other => other.id !== course.id && title.includes(other.name))) continue;
    const date = planTimeText(item);
    const depth = (visibleDepth.get(item.parentId) ?? -1) + 1;
    visibleDepth.set(item.id,depth);
    lines.push('  '.repeat(depth) + '- ' + title + (date ? '（'+date+'）' : ''));
  }
  return lines;
}

export function latestLearningReference(draft, courseId, {shared=false}={}) {
  let latest;
  const course = draft.courses.find(item => item.id === courseId);
  for (const record of course ? courseRecords(draft, course) : []) {
    if (record.kind === 'position' || shared && record.exercise) continue;
    const fields = [
      ['摘要', record.summary || record.text],
      ['原答与尝试', record.attempt],
      ['尚未解决', record.unresolved],
      ['下次继续', record.nextStep],
    ].map(([label, value])=>[label, planText(value)]).filter(([, text])=>text);
    if (!fields.length) continue;
    const time = Date.parse(record.createdAt || record.at) || 0;
    if (!latest || latest.time <= time) latest = {record, time, fields};
  }
  if (!latest) return null;
  const { record, fields, time } = latest;
  const label = record.showcase ? '示范课堂 · ' : '';
  const source = label + '本课 `LEARNING.md`' + (time ? ' · ' + new Date(time).toLocaleDateString('zh-CN') : '');
  const markdown = fields.map(([label,text])=>`- **${label}**　${excerpt(text, 400)}`).join('\n');
  return { id:record.id, source, markdown, preview:label + excerpt(planText(record.nextStep || record.unresolved || record.summary || record.text) || fields[0][1], 140) };
}

export function handoffText(draft, course, { opening = false, compact = false, agreements = [], includeAgreements = true } = {}) {
  const plan = draft.plan || {};
  const parts = [];
  const memo = [course.description, course.handoff].filter(Boolean);
  if (memo.length) parts.push([...new Set(memo)].join('\n\n'));
  const tasks = activeTasks(plan, course, draft.courses);
  if (tasks.length) parts.push('**相关待办**\n\n' + tasks.join('\n'));
  if (compact) return parts.join('\n\n');
  const progress = courseProgress(courseRecords(draft, course).filter(record=>!record.exercise)) || {};
  if(progress.markdown)parts.push('**下次从这里继续**\n\n'+progress.markdown);
  const reference = latestLearningReference(draft, course.id,{shared:true});
  if (reference) parts.push('**最近一次学习记录**\n\n' + reference.source + '\n\n' + reference.markdown);
  if (includeAgreements && agreements.some(Boolean)) parts.push('**授课时请留意**\n\n' + agreements.map((value, index) => {
    if (!value) return '';
    return (index ? '本课约定' : '全局约定') + '\n\n' + value;
  }).filter(Boolean).join('\n\n'));
  if (course.materials?.length) {
    parts.push(`**已有资料**\n\n本课有 ${course.materials.length} 份资料。打开课程资料索引，或用 course_material_index 和 read_course_material 续查。`);
  }
  if (!opening) return parts.length ? parts.join('\n\n') : '班主任还没有收到这门课的目标、任务或资料。你可以告诉班主任，也可以在本课直接开始。';
  const greeting = `我已为你建好「${course.name}」的学习空间。`;
  if (!parts.length) return greeting + '你想先从哪道题、哪一节课开始？把它发在这里，私教就能接着教。';
  return [greeting + '我把目前知道的情况交给了本课私教。', ...parts].join('\n\n');
}

export function syncWelcome(draft, course, agreements) {
  const messages = draft.messages[course.teacherId];
  if (messages?.length !== 1) return;
  const first = messages[0];
  if (first.id !== 'welcome-' + course.teacherId || first.role !== 'assistant') return;
  if (first.source?.kind !== 'advisor-handoff' && !first.text?.startsWith('你好，我是你的' + course.name + '私教。')) return;
  first.source = { kind: 'advisor-handoff', fromTeacherId: 'advisor' };
  first.text = handoffText(draft, course, {opening:true, agreements});
}
