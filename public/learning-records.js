import {renderMarkdown} from './markdown.js';
import {escapeHtml as esc,learningRecordAddress} from './text-utils.js';
const text=value=>typeof value==='string'?value:Array.isArray(value)?value.map(text).filter(Boolean).join('\n'):value&&typeof value==='object'?(value.text||value.summary||value.title||Object.values(value).map(text).filter(Boolean).join('；')):value==null?'':String(value);
const section=(label,value)=>{const content=text(value);return content?`<section class="record-section"><h4>${label}</h4><div class="message-content">${renderMarkdown(content)}</div></section>`:'';};
const address=(route,...ids)=>'#'+[route,...ids].map(encodeURIComponent).join('/');
function publication(label,event,teacherId,submissionMessageId){
  if(!event)return '';
  const link=event.messageId?address('chat',teacherId,event.messageId):
    submissionMessageId?address('board-submission',teacherId,submissionMessageId):'';
  return `<details class="record-section"><summary>${label}</summary>
    ${event.text?`<div class="message-content">${renderMarkdown(event.text)}</div>`:''}
    ${link?`<a class="record-source" href="${esc(link)}">打开${label}的位置</a>`:''}</details>`;
}
function exerciseHtml(record,courseId){
  const {exercise,teacherId,messageId}=record;
  if(!exercise)return '';
  const variant=exercise.variantOf;
  return [
    publication('题面',exercise.prompt,teacherId,messageId),
    ...exercise.priorPublications.map(item=>
      publication(item?.messageId?'当时的回复':'当时的板书',item,teacherId,messageId)),
    publication('这条原答的回复',exercise.reply,teacherId),
    variant && `<a class="record-source" href="${esc(learningRecordAddress(variant.courseId,variant.recordId))}">查看变式的原题记录</a>`,
    courseId && record.attempt && record.revision && `<button class="message-reference" type="button" data-share-record="${esc(record.id)}" data-share-course="${esc(courseId)}">把原答交给另一位老师</button>`,
  ].filter(Boolean).join('');
}
function sourceHtml(source,files){
  if(typeof source==='string')return `<span class="record-source">▤ ${esc(source)}</span>`;
  const label=source.name||source.title||source.fileName||source.materialName||source.path||'课程材料';const page=source.page||source.pageNumber||source.pages;
  const title=`${label}${page?' · 第 '+(Array.isArray(page)?page.join('、'):page)+' 页':''}`;
  const base=source.url||source.href||source.sourceUrl;
  const id=source.materialId||source.fileId||source.id;
  const inIndex=!files||!id&&!base||files.some(file=>file.id===id||(base&&file.url===base));
  const encoded=String(base||'').replace(/#/g,'%23');
  const url=encoded&&source.page&&Number.isInteger(source.page)&&/\.pdf(?:$|[?])/i.test(encoded)?encoded.split('#')[0]+'#page='+source.page:encoded;
  return inIndex&&url&&/^(?:\/files\/|https?:\/\/)/i.test(url)?`<a class="record-source" href="${esc(url)}" target="_blank" rel="noreferrer">▤ ${esc(title)}</a>`:`<span class="record-source">▤ ${esc(title)}</span>`;
}
export function renderLearningRecords(records,{courseId,files}={}){
  if(!Array.isArray(records)||!records.length)return '<div class="record-empty">还没有学习记录。老师会在取得实际进展时，留下你的尝试、给过的提示和下次继续的地方。</div>';
  const newestFirst=[...records].reverse().sort((a,b)=>(Date.parse(b.createdAt||b.at)||0)-(Date.parse(a.createdAt||a.at)||0));
  return newestFirst.map((r,i)=>{
    let date='';try{date=new Date(r.createdAt||r.at).toLocaleString('zh-CN',{month:'long',day:'numeric',hour:'2-digit',minute:'2-digit'});if(date==='Invalid Date')date='';}catch{}
    return `<article class="learning-record" data-record-id="${esc(r.id||String(i))}"><header><h3>${r.showcase?'示范课堂 · ':''}${esc(r.title||'本次学习')}</h3><time>${esc(date)}</time></header>
      ${section('实际进展',r.summary||r.text)}${section(r.showcase?'示范学生的原答与尝试':'你的原答与尝试',r.attempt)}
      ${r.exercise?exerciseHtml(r,courseId):section('已经给过的提示',Array.isArray(r.hints)?r.hints.map(h=>'- '+text(h)).join('\n'):r.hints)}
      ${section('还没解决',r.unresolved)}${section('下次从这里继续',r.nextStep)}
      <div class="record-references">
      ${courseId && r.messageId && r.revision && !r.showcase?'<button type="button" class="message-reference" data-plan-from-record="'+esc(r.id)+'" data-plan-from-course="'+esc(courseId)+'">用作学习安排依据</button>':''}
      ${r.messageId?`<button class="message-reference" data-record-message="${esc(r.messageId)}" data-record-teacher="${esc(r.teacherId||'')}">↗ 回到原对话</button>`:''}
      ${r.submissionUrl?`<button class="message-reference" data-record-snapshot="${esc(r.submissionUrl)}" data-history-message="${esc(r.messageId||'')}" data-history-teacher="${esc(r.teacherId||'')}">查看当时板书</button>`:''}</div>
      ${r.sources&&(!Array.isArray(r.sources)||r.sources.length)?`<section class="record-section"><h4>材料出处</h4><div class="record-sources">${[r.sources].flat().filter(Boolean).map(source=>sourceHtml(source,files)).join('')}</div></section>`:''}</article>`;
  }).join('');
}
