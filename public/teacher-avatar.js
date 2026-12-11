import {escapeHtml as esc} from './text-utils.js';

export function isAdvisor(teacher) {
  return teacher.role==='advisor' || ['advisor','headteacher','head'].includes(teacher.id) ||
    ['headteacher','head'].includes(teacher.role) || teacher.kind==='headteacher' ||
    teacher.isHeadteacher || (!teacher.courseId && (teacher.name||'').includes('班主任'));
}

const compass='<circle cx="12" cy="12" r="8.8"/><path d="m16 8-2.6 5.4L8 16l2.6-5.4Z"/><path d="m16 8-2.6 5.4-2.8-2.8Z" fill="currentColor" stroke="none"/>';
const face='<path d="M7.75 4.75h8.5a4 4 0 0 1 4 4v5.5a4 4 0 0 1-4 4H10l-3.75 2.5v-2.78a4 4 0 0 1-2.5-3.72v-5.5a4 4 0 0 1 4-4Z"/>';
const leftEye='<circle cx="8.6" cy="10.55" r="1.1" fill="currentColor" stroke="none"/>';
const rightEye='<circle cx="15.4" cy="10.55" r="1.1" fill="currentColor" stroke="none"/>';
const eyes=leftEye+rightEye;
const smile='<path d="M10.35 13.5q1.65 2 3.3 0"/>';
const leftSquint='<path d="M7.5 10.85q1.1-1.4 2.2 0"/>';
const rightSquint='<path d="M14.3 10.85q1.1-1.4 2.2 0"/>';
const faces=[
  eyes+smile,
  leftEye+rightSquint+smile,
  leftSquint+rightSquint+smile,
  eyes+'<circle cx="12" cy="14" r="1"/>',
  leftSquint+rightEye+smile,
  eyes+'<path d="M10.75 14h2.5"/>',
  leftEye+rightSquint+'<path d="m10.7 14 .8.8 1.8-1.8"/>',
  eyes+'<path d="M10.35 13.1h3.3q-.85 3-3.3 0Z"/>',
];
const legacyMarks=['◉','◇','△','✦','▧','◒','⬡','✳'];

function variantIndex(value) {
  let index=0;
  for (const char of value) index=(index*31+char.codePointAt(0))%faces.length;
  return index;
}

export function teacherGlyph(teacher = {}) {
  if(isAdvisor(teacher))return '<svg class="ui-glyph avatar-glyph advisor-compass" aria-hidden="true" viewBox="0 0 24 24" data-avatar-kind="advisor">'+compass+'</svg>';
  if(teacher.role==='group')return esc(teacher.avatar||'群');
  const member=legacyMarks.indexOf(teacher.avatar);
  const variant=member<0 ? variantIndex(teacher.id||'') : (variantIndex(teacher.courseId||'')+member)%faces.length;
  return '<svg class="ui-glyph avatar-glyph tutor-glyph" aria-hidden="true" viewBox="0 0 24 24" data-avatar-kind="tutor" data-avatar-variant="'+variant+'">'+face+faces[variant]+'</svg>';
}
