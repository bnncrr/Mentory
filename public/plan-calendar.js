import { escapeHtml as esc,learningRecordAddress } from './text-utils.js';
import {showcase} from './showcase-mode.js';

export function learningBasisHtml(basis){
  return basis?.courseId && basis?.recordId
    ? '<a class="record-source" href="'+esc(learningRecordAddress(basis.courseId,basis.recordId))+'">查看安排依据</a>' : '';
}

const pad = n => String(n).padStart(2,'0');
const keyOf = date => [String(date.getFullYear()).padStart(4,'0'),pad(date.getMonth()+1),pad(date.getDate())].join('-');
const localDay = key => new Date(key+'T12:00:00');
const validDay = key => typeof key==='string' && /^\d{4}-\d{2}-\d{2}$/.test(key) && key>='0001-01-01' && keyOf(localDay(key))===key;
const weekday = new Intl.DateTimeFormat('zh-CN',{weekday:'long'});
const dateTitle = new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'long',day:'numeric',weekday:'long'});
const monthTitle = new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'long'});
const weekdays = ['一','二','三','四','五','六','日'];

export function newPlanCalendar(selected) {
  return {selected:validDay(selected)?selected:keyOf(new Date())};
}

function shiftDay(key, days) {
  const date=localDay(key);
  date.setDate(date.getDate()+days);
  return keyOf(date);
}

// Keep the same day number when paging, clamping January 31 to the last day of February.
function inMonth(first,dayNumber) {
  const date=localDay(first);
  date.setMonth(date.getMonth()+1,0);
  date.setDate(Math.min(dayNumber,date.getDate()));
  return keyOf(date);
}
function shiftMonth(key,monthCount) {
  const date=localDay(key), day=date.getDate();
  date.setDate(1);date.setMonth(date.getMonth()+monthCount);
  return inMonth(keyOf(date),day);
}

function dateIndex(items) {
  const dates=new Map();
  for(const task of items) {
    // One entry for a task that is both planned and due on the same day.
    for(const key of new Set([task.scheduledDate,task.dueDate])) {
      if(!validDay(key)) continue;
      if(!dates.has(key))dates.set(key,[]);
      dates.get(key).push({task,planned:key===task.scheduledDate,due:key===task.dueDate});
    }
  }
  return dates;
}
function dayKind(entry) {
  if(entry.planned&&entry.due)return '计划并截止';
  return entry.due?'截止':'计划';
}
function mark(entry) {
  const planned='<i class="cal-mark" aria-hidden="true"></i>';
  const due='<i class="cal-mark cal-mark-due" aria-hidden="true"></i>';
  return entry.planned&&entry.due?'<span class="cal-marks">'+planned+due+'</span>':entry.due?due:planned;
}

function monthDays(selected,today,dates) {
  const first=selected.slice(0,7)+'-01', start=localDay(first);
  const weekStart=(start.getDay()+6)%7;
  const monthLength=localDay(inMonth(first,31)).getDate();
  const weeks=Math.ceil((weekStart+monthLength)/7);
  const cells=[];
  for(let n=0;n<weeks*7;n++) {
    const date=shiftDay(first,n-weekStart);
    if(!validDay(date)) { cells.push('<span aria-hidden="true"></span>'); continue; }
    const list=dates.get(date)||[], lead=list.find(entry=>entry.due&&!entry.task.done)||list.find(entry=>!entry.task.done)||list[0];
    const out=date.slice(0,7)!==selected.slice(0,7);
    const label=dateTitle.format(localDay(date))+(list.length?'，'+list.length+' 项':'');
    const extra=list.length>1?'<span class="cal-extra" aria-hidden="true">+'+(list.length-1)+'</span>':'';
    const previewTag=showcase?'span':'button';
    const previewAction=showcase?'':' type="button" data-cal-preview="'+date+'" data-edit-task="'+esc(lead?.task.id)+'" tabindex="'+(date===selected?0:-1)+'"';
    const preview=lead?'<'+previewTag+previewAction+' class="cal-preview'+(lead.task.done?' cal-complete':'')+'" title="'+esc(lead.task.title)+'">'+
      mark(lead)+'<span class="cal-preview-text">'+esc(lead.task.title)+'</span></'+previewTag+'>':'';
    cells.push('<div class="cal-slot"><button type="button" class="cal-cell'+(out?' cal-adjacent':'')+'" data-cal-day="'+date+'" aria-label="'+esc(label)+'" aria-pressed="'+(selected===date)+'"'+
      (today===date?' aria-current="date"':'')+' tabindex="'+(date===selected?0:-1)+'">'+
      '<span class="cal-number">'+Number(date.slice(-2))+'</span>'+
      (lead?'<span class="cal-day-marks" aria-hidden="true">'+mark(lead)+'</span>':'')+extra+'</button>'+preview+'</div>');
  }
  return cells.join('');
}

function agendaRow(entry,courses,taskControls) {
  const {task}=entry, id=esc(task.id);
  const course=courses.find(c=>c.id===task.courseId)?.name||task.courseLabel;
  const title=taskControls.title(task.title);
  const heading=showcase?'<span class="outline-title">'+title+'</span>':
    '<button type="button" data-edit-task="'+id+'" class="outline-title">'+title+'</button>';
  return '<li class="cal-agenda-row'+(task.done?' cal-complete':'')+'">'+
    taskControls.checkbox(task)+'<div>'+heading+
    '<div class="cal-row-meta">'+mark(entry)+'<span>'+dayKind(entry)+'</span>'+
      (course?'<span class="cal-course">'+esc(course)+'</span>':'')+learningBasisHtml(task.learningBasis)+'</div></div></li>';
}

export function planCalendarHtml(state,calendar,items,taskControls,emptyState='') {
  const today=keyOf(new Date());
  if(!validDay(calendar.selected))calendar.selected=today;
  const selected=calendar.selected, date=localDay(selected);
  const dates=dateIndex(items), entries=dates.get(selected)||[];
  const days=monthDays(selected,today,dates);
  const firstMonth=selected.startsWith('0001-01'),lastMonth=selected.startsWith('9999-12');
  return '<section class="plan-calendar" data-cal-selected="'+selected+'" aria-label="安排日历"><div class="cal-layout"><div class="cal-month">'+
    '<header class="cal-heading"><details class="cal-jump"><summary aria-label="'+monthTitle.format(date)+'，选择日期">'+monthTitle.format(date)+'<span aria-hidden="true">⌄</span></summary>'+
      '<form class="cal-jump-form"><label class="ui-field ui-field--block">跳到日期<input class="ui-input" name="date" type="date" min="0001-01-01" max="9999-12-31" value="'+selected+'" required></label>'+
      '<button class="ui-control ui-control--secondary" type="submit">前往</button></form></details>'+
      '<div class="cal-paging"><button type="button" class="ui-control ui-control--quiet cal-arrow" data-cal-prev aria-label="上个月"'+(firstMonth?' disabled':'')+'>‹</button>'+
      '<button type="button" class="ui-control ui-control--quiet" data-cal-today>今天</button><button type="button" class="ui-control ui-control--quiet cal-arrow" data-cal-next aria-label="下个月"'+(lastMonth?' disabled':'')+'>›</button></div></header>'+
    '<div class="cal-weekdays" aria-hidden="true">'+weekdays.map(day=>'<span>周'+day+'</span>').join('')+'</div>'+
    '<div class="cal-grid" role="group" aria-label="选择一天，可用方向键移动">'+days+'</div>'+
    '<div class="cal-key"><span>'+mark({planned:true})+'计划日</span><span>'+mark({due:true})+'截止日</span></div></div>'+
    '<section class="cal-agenda" aria-label="所选日期的安排"><header><div><h3><time datetime="'+selected+'">'+(date.getMonth()+1)+' 月 '+date.getDate()+' 日</time></h3>'+
      '<span class="cal-week">'+weekday.format(date)+'</span></div></header>'+
      '<div aria-live="polite">'+(entries.length?'<ul class="cal-agenda-list">'+entries.map(entry=>agendaRow(entry,state.courses||[],taskControls)).join('')+'</ul>':
        (emptyState||'<p class="cal-empty">这一天尚无安排。</p>'))+'</div></section></div></section>';
}

// Background updates may replace the page while a student is choosing a date.
export function captureCalendarFocus(host) {
  const previous=host.querySelector('.plan-calendar');
  if(!previous)return null;
  const selected=previous.dataset.calSelected;
  const jump=previous.querySelector('.cal-jump[open]');
  const draft=jump?.querySelector('input').value;
  const active=document.activeElement;
  let selector='';
  if(previous.contains(active)) {
    if(active.matches('input[name=date]'))selector='.cal-jump-form input';
    else if(active.matches('summary'))selector='.cal-jump summary';
    else if(active.matches('.cal-jump-form button'))selector='.cal-jump-form button';
    else if(active.closest('.cal-agenda')) {
      const attr=active.hasAttribute('data-edit-task')?'data-edit-task':'data-toggle-task';
      if(active.hasAttribute(attr))selector='.cal-agenda ['+attr+'="'+CSS.escape(active.getAttribute(attr))+'"]';
    } else {
      const action=[...active.attributes].find(attr=>attr.name.startsWith('data-cal-'));
      if(action)selector='['+action.name+'="'+CSS.escape(action.value)+'"]';
    }
  }
  if(draft===undefined&&!selector)return null;
  return nextHost => {
    const next=nextHost.querySelector('.plan-calendar');
    if(!next||next.dataset.calSelected!==selected)return;
    if(draft!==undefined){
      next.querySelector('.cal-jump').open=true;
      next.querySelector('.cal-jump-form input').value=draft;
    }
    if(selector){
      const target=next.querySelector(selector)||next.querySelector('[data-cal-day][aria-pressed=true]');
      target?.focus({preventScroll:true});
    }
  };
}

export function bindPlanCalendar(root,{getCalendar,render}) {
  function select(key,focus) {
    if(!validDay(key))return;
    const jump=root.querySelector('.plan-calendar .cal-jump[open]');
    if(jump)jump.open=false;
    getCalendar().selected=key;
    render();
    const target=focus&&root.querySelector('.plan-calendar '+focus+':not(:disabled)');
    (target||root.querySelector('[data-cal-day="'+key+'"]'))?.focus({preventScroll:true});
  }
  root.addEventListener('click',event=>{
    const openJump=root.querySelector('.plan-calendar .cal-jump[open]');
    if(openJump&&!openJump.contains(event.target))openJump.open=false;
    const button=event.target.closest('.plan-calendar button');
    if(!button)return;
    const selected=getCalendar().selected;
    if(button.hasAttribute('data-cal-day'))select(button.dataset.calDay);
    else if(button.hasAttribute('data-cal-prev'))select(shiftMonth(selected,-1),'[data-cal-prev]');
    else if(button.hasAttribute('data-cal-next'))select(shiftMonth(selected,1),'[data-cal-next]');
    else if(button.hasAttribute('data-cal-today'))select(keyOf(new Date()),'[data-cal-today]');
    else if(button.hasAttribute('data-cal-preview'))select(button.dataset.calPreview,'[data-cal-preview="'+button.dataset.calPreview+'"]');
  });
  root.addEventListener('submit',event=>{
    const form=event.target;
    if(!form.matches('.plan-calendar .cal-jump-form'))return;
    event.preventDefault();
    select(form.elements.date.value);
  });
  root.addEventListener('keydown',event=>{
    const jump=event.target.closest('.cal-jump[open]');
    if(jump&&event.key==='Escape') {event.preventDefault();jump.open=false;jump.querySelector('summary').focus();return;}
    const button=event.target.closest('.plan-calendar [data-cal-day]');
    if(!button||event.altKey||event.metaKey||event.ctrlKey)return;
    const day=button.dataset.calDay, index=(localDay(day).getDay()+6)%7;
    const offsets={ArrowLeft:-1,ArrowRight:1,ArrowUp:-7,ArrowDown:7,Home:-index,End:6-index};
    if(Object.hasOwn(offsets,event.key)){event.preventDefault();select(shiftDay(day,offsets[event.key]));}
    else if(event.key==='PageUp'||event.key==='PageDown'){event.preventDefault();select(shiftMonth(day,event.key==='PageUp'?-1:1));}
  });
}
