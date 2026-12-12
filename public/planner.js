import {showcase} from './showcase-mode.js';
import {courseFileCount} from './material-index.js';
import { courseAvatar } from './course-directory.js';
import { escapeHtml as esc } from './text-utils.js';
import { renderMarkdown } from './markdown.js';
import {newPlanCalendar,planCalendarHtml,bindPlanCalendar,captureCalendarFocus,learningBasisHtml} from './plan-calendar.js';
import {workspaceKey} from './workspace-context.js';

const stamp = date => [date.getFullYear(), String(date.getMonth()+1).padStart(2,'0'), String(date.getDate()).padStart(2,'0')].join('-');
const offset = (date, days) => new Date(date.getFullYear(), date.getMonth(), date.getDate()+days, 12);
const fmt = (date,options) => date.toLocaleDateString('zh-CN',options);
const parse = key => new Date(key + 'T12:00:00');

function nextDate(task,today) {
  const planDay=task.scheduledDate, deadline=task.dueDate;
  // An elapsed study day does not displace a still-active deadline on that item.
  if(deadline && (!planDay || planDay<today))return deadline;
  if(deadline && planDay)return planDay<deadline?planDay:deadline;
  return planDay>=today?planDay:(deadline||'');
}
const courseLabel = (task,courses) => courses.find(c=>c.id===task.courseId)?.name || task.courseLabel || task.courseName || task.course || '';
const heatState = {key:''};
const heatDate = new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'long',day:'numeric'});
const heatLevels=[
  {min:0,label:'0 次'}, {min:1,label:'1–2 次'}, {min:3,label:'3–5 次'},
  {min:6,label:'6–10 次'}, {min:11,label:'10 次以上'},
];

function dayDetails(date,courses,turns) {
  const prefix=fmt(date,{month:'long',day:'numeric'})+' '+fmt(date,{weekday:'short'});
  if(!turns)return prefix+' · 这天没有学习记录';
  const detail=Array.from(courses,([name,count])=>name+' '+count+' 轮').join('、');
  return prefix+' · 完成 '+turns+' 轮学习'+(detail?'（'+detail+'）':'');
}
export function buildHeatmapModel(state,nowDate=new Date()) {
  const today=offset(nowDate,0);
  const roster=new Map([...(state.teachers||[]),...(state.groups||[])].map(contact=>[contact.id,contact.courseId]));
  const names=new Map((state.courses||[]).map(course=>[course.id,course.name]));
  const start=offset(today,-(today.getDay()+6)%7-7*52), todayKey=stamp(today);
  const weeks=[],months=[];
  let activeDays=0,streak=0;
  const active=key=>Object.values(state.activity?.[key]||{}).some(count=>count>0);
  for(let w=0;w<53;w++){
    const week=[];
    for(let d=0;d<7;d++){
      const date=offset(start,w*7+d), key=stamp(date);
      const dateLabel=heatDate.format(date);
      if(key>todayKey){week.push({key,future:true,title:dateLabel+' · 没有学习记录'});continue;}
      if((w===0 && d===0) || date.getDate()===1){
        months.push({column:w,month:date.getMonth()+1,year:date.getFullYear()});
      }
      let turns=0;
      const courses=new Map();
      for(const [id,count] of Object.entries(state.activity?.[key]||{})){
        const name=names.get(roster.get(id)) || (id==='advisor'?'班主任':'未分科');
        turns+=count;
        courses.set(name,(courses.get(name)||0)+count);
      }
      if(turns)activeDays++;
      const detail=turns?'学习 '+turns+' 次':'没有学习记录';
      week.push({key,level:heatLevels.findLastIndex(({min})=>turns>=min), title:dateLabel+' · '+detail,
        label:dayDetails(date,courses,turns)});
    }
    weeks.push(week);
  }
  while(active(stamp(offset(today,-streak))))streak++;
  return {weeks,months:months.slice(-12),activeDays,streak,todayKey};
}
function heatmap(state,nowDate) {
  if(!Object.keys(state.activity??{}).length)return '';
  const {weeks,months,activeDays,streak,todayKey}=buildHeatmapModel(state,nowDate);
  if(!activeDays)return '';
  const days=weeks.flat(), selected=days.find(cell=>!cell.future&&cell.key===heatState.key);
  if(!selected)heatState.key='';
  const focusKey=selected?.key||todayKey;
  const labels=months.map(({column,month,year})=>`<span style="grid-column:${column+1}">${month===1?year+'年\n':''}${month}月</span>`);
  const cells=days.map(({key,future,level,label,title})=>future
    ?`<span class="heat-future" aria-hidden="true" title="${esc(title)}"></span>`
    :`<button type="button" class="heat-cell" data-day="${key}" data-level="${level}" tabindex="${key===focusKey?0:-1}" aria-pressed="${key===selected?.key}" aria-label="${esc(label)}" title="${esc(title)}"></button>`);
  const summary=streak?'连续学习 '+streak+' 天':activeDays?'今天学一轮就能重新续上':'从今天开始记录你的学习足迹';
  const legend=heatLevels.map(({label},index)=>`<i data-level="${index}" aria-hidden="true" title="${label}"></i>`).join('');
  const legendLabel='学习活跃度由少到多，'+heatLevels.map(({label})=>label).join('、');
  return `<section class="activity-sheet" aria-label="学习足迹"><header><h3>学习足迹</h3><span class="heat-range">近一年</span></header>
    <div class="activity-stat"><strong>${activeDays}</strong> 天有学习记录<span>${summary}</span></div>
    <div class="heat-scroll"><div class="heat-frame"><div class="heat-months">${labels.join('')}</div><div class="heat-weekdays"><span>一</span><span>四</span><span>日</span></div><div class="heat-grid" role="group" aria-label="每日学习足迹，可用方向键选择日期">${cells.join('')}</div></div></div>
    <footer><span class="heat-detail" aria-live="polite">${selected?esc(selected.label):'点击或用方向键查看每天的学习足迹'}</span>
    <div class="heat-legend" role="img" aria-label="${legendLabel}">少${legend}多</div></footer></section>`;
}

function overviewTask(task,courses,today) {
  const upcoming=nextDate(task,today);
  const date=upcoming ? `<time class="agenda-date" datetime="${esc(upcoming)}"><span>${upcoming.slice(0,4)!==today.slice(0,4)?upcoming.slice(0,4)+' / ':''}${Number(upcoming.slice(5,7))} 月</span><b>${Number(upcoming.slice(8))}</b></time>` : '';
  return `<article class="agenda-row">${date}${taskCheckbox(task)}<div class="task-body">${taskTitle(task,'task-title',esc(task.title))}<div class="task-meta">${timingHtml(task,upcoming)}${courseLabel(task,courses)?`<span>${esc(courseLabel(task,courses))}</span>`:''}${task.duration?`<span>${esc(task.duration)} 分钟</span>`:''}</div></div></article>`;
}
export function advisorOverview(state,nowDate=new Date()) {
  const {plan={},courses=[],teachers=[]}=state, today=stamp(nowDate);
  const activeCourses=courses.filter(c=>!c.archived);
  const starter=showcase?'':state.config?.configured||state.config?.mode==='mock'
    ? '<button class="ui-control ui-control--primary" data-start-course>添加第一门课</button><p>也可以直接把资料发给班主任。</p>'
    : '<p>连接模型后就能开始对话。也可以先添加课程或上传资料。</p>';
  const next=(plan.items||[]).filter(t=>!t.done).sort((a,b)=>(nextDate(a,today)||'9999-99').localeCompare(nextDate(b,today)||'9999-99')).slice(0,3);
  return `<div class="overview-wrap"><div class="overview-head"><h2>全科学习总览</h2><time>${fmt(nowDate,{month:'long',day:'numeric',weekday:'long'})}</time></div>${heatmap(state,nowDate)}
    ${next.length?`<section class="overview-agenda"><header class="section-top"><h3>接下来的安排</h3><button id="advisor-edit-plan" class="ui-control ui-control--quiet link-control">查看学习安排 ›</button></header>${next.map(t=>overviewTask(t,courses,today)).join('')}</section>`:''}
    <section><header class="section-top"><h3>课程空间</h3></header><div class="advisor-courses">${activeCourses.slice(0,6).map(c=>{const people=teachers.filter(t=>t.courseId===c.id&&t.role!=='group').length;const detail=[people?people+' 位老师':'',courseFileCount(c).toLocaleString('zh-CN')+' 份资料'].filter(Boolean).join(' · ');return `<button class="ui-row advisor-course" data-advisor-course="${esc(c.id)}" title="打开${esc(c.name)}的课堂空间" aria-label="打开${esc(c.name)}的课堂空间">${courseAvatar(c)}<span><strong>${esc(c.name)}</strong><small>${esc(detail)}</small></span><span aria-hidden="true">›</span></button>`;}).join('')||starter}</div>${activeCourses.length>6?'<button class="ui-control ui-control--quiet link-control browse-courses" data-browse-courses>查看全部 '+activeCourses.length+' 门在学课程 ›</button>':''}</section></div>`;
}
const planViews = new Map();

function viewFor(state) {
  const id = state.workspace?.id || 'local';
  if (!planViews.has(id)) {
    let saved;
    try {saved=JSON.parse(localStorage.getItem(workspaceKey('plan-view')));}catch{}
    planViews.set(id,{
      view:saved?.view==='calendar'?'calendar':'outline',
      calendar:newPlanCalendar(saved?.selected),
      courseFilter:typeof saved?.courseFilter==='string'?saved.courseFilter:'',
      showDone:saved?.showDone!==false,
      folded:new Set(),adding:null,addDrafts:new Map(),
    });
  }
  return planViews.get(id);
}

function planGlyph(name) {
  const paths={
    outline:'M8 6h12M8 12h9M8 18h12M3 6h.1M3 12h.1M3 18h.1',
    calendar:'M6 4h12a2 2 0 0 1 2 2v13H4V6a2 2 0 0 1 2-2zm2-2v4m8-4v4M4 9h16',
    discuss:'M6 4h12a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H10l-5 4v-4a2 2 0 0 1-2-2V7a3 3 0 0 1 3-3zM7 9h9M7 12h6',
    edit:'m14 5 5 5M4 20l5-1L20 8a2 2 0 0 0-5-5L4 14z',
    plus:'M12 5v14M5 12h14',fold:'m9 5 7 7-7 7',more:'M4 12h1m6 0h1m6 0h1'
  };
  return '<svg class="ui-glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="'+paths[name]+'"/></svg>';
}

function timingHtml(task, displayedDate='') {
  const today=stamp(new Date());
  function dateTag(value,action) {
    if(!value)return '';
    const text=value===displayedDate?'':fmt(parse(value),{month:'numeric',day:'numeric',...(value.slice(0,4)!==today.slice(0,4)?{year:'numeric'}:{})})+' ';
    return '<time datetime="'+esc(value)+'" class="'+(action.includes('截止')&&!task.done?'outline-due':'')+'">'+esc(text)+action+'</time>';
  }
  const label=task.dateLabel?'<span>'+esc(task.dateLabel)+'</span>':'';
  if(task.scheduledDate && task.scheduledDate===task.dueDate)return label+dateTag(task.scheduledDate,'安排并截止');
  return label+dateTag(task.scheduledDate,'安排')+dateTag(task.dueDate,'截止');
}

function titleHtml(text) {
  if(!/[*`$\\_\[]/.test(text))return esc(text);
  const template=document.createElement('template');
  template.innerHTML=renderMarkdown(text,{inline:true});
  // The whole title opens the editor. Keep its typesetting with one focus target.
  for(const link of template.content.querySelectorAll('a'))link.replaceWith(...link.childNodes);
  for(const image of template.content.querySelectorAll('img'))image.replaceWith(image.alt||'图片');
  for(const math of template.content.querySelectorAll('[data-tex]')){
    for(const attr of ['role','tabindex','data-tex','title'])math.removeAttribute(attr);
  }
  return template.innerHTML;
}

function taskTitle(task,style,label) {
  return showcase?'<span class="'+style+'">'+label+'</span>':
    '<button class="'+style+'" data-edit-task="'+esc(task.id)+'">'+label+'</button>';
}

function taskCheckbox(task) {
  if(showcase)return '<span role="checkbox" class="task-check" aria-checked="'+Boolean(task.done)+'" aria-disabled="true" aria-label="'+esc(task.title)+'">'+(task.done?'✓':'')+'</span>';
  return '<button type="button" role="checkbox" class="task-check" aria-checked="'+Boolean(task.done)+'" aria-label="'+esc(task.title)+'" data-toggle-task="'+esc(task.id)+'">'+(task.done?'✓':'')+'</button>';
}

function outlineRow(task,depth,hasChildren,view,courses,siblings) {
  const id=esc(task.id), title=esc(task.title), course=courseLabel(task,courses);
  const expanded=!view.folded.has(task.id), place='style="--depth:'+Math.min(depth,5)+'"';
  const options=showcase?'':'<details class="outline-options ui-menu"><summary aria-label="更多操作：'+title+'" title="更多操作">'+planGlyph('more')+'</summary><div class="outline-menu ui-menu-panel">'+
    '<button type="button" class="ui-menu-item" data-parent-task="'+id+'">添加子项</button>'+
    (view.courseFilter?'':'<button type="button" class="ui-menu-item" data-plan-move="up" data-item="'+id+'" '+(siblings[0].id===task.id?'disabled':'')+'>向上移一项</button>'+
    '<button type="button" class="ui-menu-item" data-plan-move="down" data-item="'+id+'" '+(siblings.at(-1).id===task.id?'disabled':'')+'>向下移一项</button>')+
    '<button type="button" class="ui-menu-item" data-discuss-plan="'+id+'">和班主任商量这条</button></div></details>';
  return '<div role="listitem" class="outline-line'+(hasChildren?' outline-parent':'')+(task.done?' done':'')+'" data-outline-id="'+id+'" '+place+'>'+
    (hasChildren?'<button class="outline-fold" data-plan-fold="'+id+'" aria-expanded="'+expanded+'" aria-label="'+(expanded?'收起':'展开')+title+'">'+planGlyph('fold')+'</button>':'<span class="outline-gutter"></span>')+
    taskCheckbox(task)+
    '<div class="outline-copy">'+taskTitle(task,'outline-title',titleHtml(task.title))+
      (course||task.duration||task.learningBasis?'<div class="outline-meta">'+
        [course&&esc(course),task.duration&&esc(task.duration)+' 分钟',learningBasisHtml(task.learningBasis)].filter(Boolean).join(' · ')+'</div>':'')+'</div>'+
    '<div class="outline-time">'+timingHtml(task)+'</div><div class="outline-tools">'+options+'</div></div>';
}

function inlineAddition(adding,depth=0) {
  return '<form class="outline-add-form" data-control-region="plan-add-form" data-parent="'+esc(adding.parentId)+'" style="--depth:'+Math.min(depth,5)+'" aria-label="写一条安排">'+planGlyph('plus')+
    '<input class="ui-input" aria-label="新安排" id="outline-new-text" autocomplete="off" placeholder="写下想做的事…" value="'+esc(adding.text)+'" required '+(adding.pending?'readonly':'')+'>'+
    '<button type="submit" class="ui-control ui-control--primary" '+(adding.pending?'disabled':'')+'>写入</button><button type="button" class="ui-control ui-control--quiet" data-cancel-plan-add '+(adding.pending?'disabled':'')+'>取消</button></form>';
}

function courseKey(item) {
  return item.courseId?'course:'+item.courseId:item.courseLabel?'label:'+item.courseLabel:'';
}
function selectedCourse(key) {
  if(key.startsWith('course:'))return {courseId:key.slice(7)};
  if(key.startsWith('label:'))return {courseLabel:key.slice(6)};
  return {};
}
// A child inherits its nearest course. Keep a mixed-course tree intact on disk,
// lifting matching descendants only in the filtered view.
function filteredItems(items,filter) {
  if(!filter)return items;
  const children=Map.groupBy(items,item=>item.parentId||''), result=[];
  const pending=[...(children.get('')||[])].reverse().map(item=>({item,owner:'',parent:''}));
  while(pending.length){
    const {item,owner,parent}=pending.pop();
    const key=courseKey(item)||owner, match=(key||'unassigned')===filter;
    if(match)result.push(parent===item.parentId?item:{...item,parentId:parent});
    const branch=children.get(item.id)||[];
    for(let i=branch.length-1;i>=0;i--)pending.push({item:branch[i],owner:key,parent:match?item.id:parent});
  }
  return result;
}
function filterControl(state,view) {
  const choices=new Map([['','全部课程']]);
  for(const c of state.courses)choices.set('course:'+c.id,c.name+(c.archived?'（已归档）':''));
  for(const row of state.plan.items)if(row.courseLabel&&!row.courseId)choices.set('label:'+row.courseLabel,row.courseLabel);
  choices.set('unassigned','未分科');
  if(!choices.has(view.courseFilter))view.courseFilter='';
  return '<select class="plan-course-filter ui-select" aria-label="按课程筛选" '+(view.adding?.pending?'disabled':'')+'>'+
    [...choices].map(([value,label])=>'<option value="'+esc(value)+'" '+(value===view.courseFilter?'selected':'')+'>'+esc(label)+'</option>').join('')+'</select>';
}
function outlineHtml(state,view,rows) {
  const children=Map.groupBy(rows,t=>t.parentId||'');
  if(view.adding?.parentId && !state.plan.items.some(t=>t.id===view.adding.parentId))view.adding.parentId='';
  const list=[];
  const pending=[...(children.get('')||[])].reverse().map(item=>({item,depth:0}));
  while(pending.length){
    const {item:task,depth,add}=pending.pop();
    if(add){list.push(inlineAddition(view.adding,depth));continue;}
    const visible=view.showDone||!task.done;
    const addingChild=view.adding?.parentId===task.id;
    const branch=children.get(task.id)||[];
    if(visible)list.push(outlineRow(task,depth,Boolean(branch.length||addingChild),view,state.courses,children.get(task.parentId||'')));
    if(addingChild)pending.push({add:true,depth:depth+1});
    if(!visible||!view.folded.has(task.id)){
      for(let i=branch.length-1;i>=0;i--)pending.push({item:branch[i],depth:visible?depth+1:depth});
    }
  }
  return '<section class="outline-sheet" aria-label="安排清单">'+
    (view.adding?.parentId===''?inlineAddition(view.adding):'')+
    '<div class="outline-list" role="list" aria-label="安排条目">'+list.join('')+'</div>'+
    (!list.length && !view.adding ? planEmptyState(state.plan.items.length>0) : '')+'</section>';
}

function planAddButton(variant) {
  return '<button type="button" class="ui-control ui-control--'+variant+' outline-add" data-add-task>'+planGlyph('plus')+'添加安排</button>';
}

function planEmptyState(filtered) {
  return '<section class="ui-state" data-control-region="plan-empty"><h2>'+(filtered?'当前筛选下没有安排':'还没有学习安排')+'</h2><p>'+
    (filtered?'在当前范围添加安排，或更改课程筛选。':'先写下安排，时间可以稍后补。')+'</p>'+planAddButton('primary')+'</section>';
}

export function planPage(state) {
  const view=viewFor(state), filter=filterControl(state,view), rows=filteredItems(state.plan.items,view.courseFilter);
  const shown=view.showDone?rows:rows.filter(task=>!task.done);
  const tabs=[['outline','清单'],['calendar','日历']].map(([key,label])=>'<button type="button" class="ui-tab" data-plan-view="'+key+'" aria-pressed="'+(view.view===key)+'">'+planGlyph(key)+label+'</button>').join('');
  const completed=rows.some(t=>t.done)?'<button type="button" class="ui-control ui-control--quiet" data-plan-completed aria-pressed="'+view.showDone+'">'+(view.showDone?'隐藏':'显示')+'已完成</button>':'';
  const add=shown.length?planAddButton('quiet'):'';
  const bulk=view.view==='outline'&&state.plan.items.length>0?'<button type="button" id="edit-plan" class="ui-control ui-control--secondary plan-edit" aria-label="批量编辑" title="批量编辑">'+planGlyph('edit')+'<span>批量编辑</span></button>':'';
  return '<article class="planner plan-document" aria-label="完整学习安排"><header class="plan-toolbar"><div class="plan-switch" role="group" aria-label="学习安排视图">'+tabs+'</div>'+
    '<div class="plan-header-actions">'+bulk+
    '<button type="button" data-discuss-plan class="ui-control ui-control--secondary plan-discuss">'+planGlyph('discuss')+'<span>和班主任商量</span></button></div></header>'+
    '<div class="plan-filters">'+filter+'<div class="plan-filter-actions">'+completed+add+'</div></div>'+
    (view.view==='calendar'?planCalendarHtml(state,view.calendar,shown,{checkbox:taskCheckbox,title:titleHtml},
      shown.length?'':planEmptyState(state.plan.items.length>0)):outlineHtml(state,view,rows))+'</article>';
}

// The same item may be visible in the month, agenda and overview at once.
function planFocusSelector(button) {
  if(!button?.matches('button'))return '';
  const area=['.cal-grid','.cal-agenda','.overview-agenda','.outline-list','.plan-document'].find(selector=>button.closest(selector));
  if(!area)return '';
  if(button.id)return area+' #'+CSS.escape(button.id);
  const attr=button.getAttributeNames().find(name=>name.startsWith('data-'));
  const task=button.dataset.calPreview?'[data-edit-task="'+CSS.escape(button.dataset.editTask)+'"]':'';
  return attr?area+' ['+attr+'="'+CSS.escape(button.getAttribute(attr))+'"]'+task:'';
}

function restoreTaskFocus(selector) {
  if(!selector||document.querySelector('dialog[open]'))return;
  const fallback=selector.startsWith('.overview-agenda')?'#advisor-edit-plan':'.plan-document [data-add-task]';
  const day=selector.startsWith('.cal-')&&document.querySelector('.cal-cell[aria-pressed=true]');
  const next=document.querySelector(selector)||day||document.querySelector(fallback);
  if(next?.checkVisibility())next.focus({preventScroll:true});
}

export function renderPlan(host,state) {
  const restoreCalendar=captureCalendarFocus(host);
  const old=document.activeElement;
  const editing=old?.id==='outline-new-text' && host.contains(old);
  const start=editing?old.selectionStart:0,end=editing?old.selectionEnd:0;
  const filterFocused=old?.matches('.plan-course-filter') && host.contains(old);
  const focusedAction=host.contains(old)&&!old.closest('.plan-calendar,.outline-options,.outline-add-form')?planFocusSelector(old):'';
  const menu=host.querySelector('.outline-options[open]'), menuRow=menu?.closest('[data-outline-id]').dataset.outlineId;
  const menuFocus=menu?.contains(old)?[...menu.querySelectorAll('summary, button')].indexOf(old):-1;
  // Do not detach the active input (including a Chinese IME composition) during an SSE refresh.
  const former=host.querySelector('.outline-add-form');
  const next=document.createElement('template');next.innerHTML=planPage(state);
  const calendar=old?.matches('.cal-jump-form input')&&host.contains(old)?old.closest('.plan-calendar'):null;
  const nextCalendar=calendar&&next.content.querySelector('.plan-calendar');
  if(nextCalendar&&calendar.dataset.calSelected===nextCalendar.dataset.calSelected){
    // A native date field can hold a partial year or an open picker that input.value cannot represent.
    host.querySelector('.plan-filters').replaceWith(next.content.querySelector('.plan-filters'));
    for(const selector of ['.cal-grid','.cal-agenda'])calendar.querySelector(selector).replaceWith(nextCalendar.querySelector(selector));
    return;
  }
  const fresh=next.content.querySelector('.outline-add-form');
  if(editing && former && fresh && former.dataset.parent===fresh.dataset.parent && !viewFor(state).adding?.pending){
    const current=host.querySelector('.outline-sheet'), updated=next.content.querySelector('.outline-sheet');
    // Keep the field mounted. Replace just the siblings before and after it.
    const container=former.parentElement, freshContainer=fresh.parentElement;
    function keepForm(oldContainer,newContainer,kept,newKept){
      while(kept.previousSibling)kept.previousSibling.remove();
      while(newKept.previousSibling)oldContainer.prepend(newKept.previousSibling);
      while(kept.nextSibling)kept.nextSibling.remove();
      while(newKept.nextSibling)oldContainer.append(newKept.nextSibling);
    }
    keepForm(container,freshContainer,former,fresh);
    if(container!==current)keepForm(current,updated,container,freshContainer);
    host.querySelector('.plan-filters').replaceWith(next.content.querySelector('.plan-filters'));
  }else host.replaceChildren(next.content);
  if(filterFocused)host.querySelector('.plan-course-filter')?.focus({preventScroll:true});
  if(focusedAction)(host.querySelector(focusedAction)||host.querySelector('[data-add-task]'))?.focus({preventScroll:true});
  restoreCalendar?.(host);
  if(menuRow){
    const restored=host.querySelector('[data-outline-id="'+CSS.escape(menuRow)+'"] .outline-options');
    if(restored){restored.open=true;if(menuFocus>=0)restored.querySelectorAll('summary, button')[menuFocus]?.focus({preventScroll:true});}
  }
  if(editing&&!host.contains(old)){
    const input=host.querySelector('#outline-new-text');
    if(input){input.focus({preventScroll:true});input.setSelectionRange(start,end);}
  }
}

function taskFields(task,items,courses,{expanded=false}={}) {
  const descendants=new Set([task.id]), children=Map.groupBy(items,t=>t.parentId);
  const pending=task.id?[task.id]:[];
  while(pending.length){for(const child of children.get(pending.pop())||[])if(!descendants.has(child.id)){descendants.add(child.id);pending.push(child.id);}}
  return `<label class="field">安排内容<textarea name="title" required rows="2" placeholder="想做什么？">${esc(task.title||'')}</textarea></label>
    <details class="task-extra" ${expanded?'open':''}><summary>时间与归属</summary><div class="field-row">
      <label class="field">计划日<input type="date" name="scheduledDate" value="${esc(task.scheduledDate||'')}"></label>
      <label class="field">截止日<input type="date" name="dueDate" value="${esc(task.dueDate||'')}"></label></div>
    <label class="field">大致时间<input name="dateLabel" value="${esc(task.dateLabel||'')}" placeholder="例如寒假"></label>
    <div class="field-row"><label class="field">所属课程<select name="courseId"><option value="">${esc(task.courseLabel||'未指定')}</option>${courses.map(c=>`<option value="${esc(c.id)}" ${task.courseId===c.id?'selected':''}>${esc(c.name)}</option>`).join('')}</select></label>
    <label class="field">预计用时（分钟）<input name="duration" type="number" min="1" step="1" value="${esc(task.duration??'')}"></label></div>
    <label class="field">上级条目<select name="parentId"><option value="">清单顶层</option>${items.filter(t=>!descendants.has(t.id)).map(t=>`<option value="${esc(t.id)}" ${task.parentId===t.id?'selected':''}>${esc(t.title)}</option>`).join('')}</select></label></details>`;
}

// Reconcile by task ID and by field so a second editor can keep unrelated changes.
function recoverDraft(base, local, latest) {
  const conflicts=[];
  const labels={title:'任务内容',parentId:'上级任务',dueDate:'截止日期',scheduledDate:'计划日',dateLabel:'大致时间',duration:'预计用时',courseId:'关联课程',done:'完成状态'};
  function applyFields(original, mine, theirs, fields, subject='') {
    const result={...theirs};
    for (const key of fields) {
      if (mine[key]===original[key]) continue;
      if (theirs[key]!==original[key] && mine[key]!==theirs[key]) {
        conflicts.push(subject+(labels[key]||key)+'，当前值为「'+(theirs[key]??'空')+'」');
      }
      result[key]=mine[key];
    }
    return result;
  }
  const items=new Map(latest.items.map(t=>[t.id,t])), mine=new Map(local.items.map(t=>[t.id,t]));
  for (const old of base.items) {
    const draft=mine.get(old.id), current=items.get(old.id);
    if (!draft && current) {
      if (JSON.stringify(current)!==JSON.stringify(old)) conflicts.push('「'+current.title+'」已被更新，草稿移除了此任务');
      items.delete(old.id);
    } else if (draft && current) {
      items.set(old.id,applyFields(old,draft,current,['title','parentId','dueDate','scheduledDate','duration','courseId','done','dateLabel','courseLabel'],'「'+current.title+'」的'));
    } else if (draft && JSON.stringify(draft)!==JSON.stringify(old)) {
      conflicts.push('「'+draft.title+'」已从当前安排中移除，草稿保留了此任务');
      items.set(old.id,draft);
    }
    mine.delete(old.id);
  }
  for (const task of mine.values()) items.set(task.id,task);
  // A child added in the other editor may have lost its parent through a local removal.
  const ancestors=new Map([...base.items,...latest.items].map(task=>[task.id,task]));
  for (const task of items.values()) {
    if (!task.parentId || items.has(task.parentId)) continue;
    const removed=ancestors.get(task.parentId);
    let parent=removed?.parentId;
    while(parent && !items.has(parent)) parent=ancestors.get(parent)?.parentId;
    items.set(task.id,{...task,parentId:parent || ''});
    conflicts.push('「'+task.title+'」原来的上级任务已移除，已保留在最近的有效层级');
  }
  return {draft:{...latest,items:[...items.values()]},conflicts};
}

export function bindPlanner({snapshot,showModal,closeModal,api,refresh,render,report,discuss}) {
  function renderViewChange() {
    const {view,calendar,courseFilter,showDone}=viewFor(snapshot());
    try {localStorage.setItem(workspaceKey('plan-view'),JSON.stringify({view,selected:calendar.selected,courseFilter,showDone}));}catch{}
    render();
  }
  async function save(path,body) {
    await api(path,body);
    await refresh();
    render();
  }
  function formSubmit(form,submit) {
    form.onsubmit=async e=>{
      e.preventDefault();
      const button=form.querySelector('[type=submit]'), status=form.querySelector('[role=status]');
      button.disabled=true;
      try {if (await submit(Object.fromEntries(new FormData(form)))!==false && form.isConnected) closeModal();}
      catch(error){status.textContent=error.message;button.disabled=false;}
    };
  }
  // Preserve a receipt across a network retry, and give a changed draft a new receipt.
  function submission(path) {
    let previous, operationId;
    return body=>{
      const contents=JSON.stringify(body);
      if(contents!==previous){previous=contents;operationId=crypto.randomUUID();}
      return save(path,{...body,operationId});
    };
  }
  async function recoverPlanEdit(error,{base,local,form,returnToDocument}) {
    if (error.status!==409 && error.status!==404) throw error;
    await refresh();
    if(!form.isConnected || !form.closest('dialog')?.open)return false;
    const latest=snapshot().plan, {draft,conflicts}=recoverDraft(base,local,latest);
    const notice=conflicts.length
      ? '学习安排已更新。同一处有两种改动，请核对后再保存。编辑框中保留了你的改动。<ul>'+conflicts.map(v=>'<li>'+esc(v)+'</li>').join('')+'</ul>'
      : '学习安排已更新，已把你的修改合并到最新内容。请核对后再保存。';
    const originals=new Map(base.items.map(row=>[row.id,row]));
    const changedIds=new Set(local.items.filter(row=>JSON.stringify(row)!==JSON.stringify(originals.get(row.id))).map(row=>row.id));
    editPlan({base:latest,plan:draft,conflictNotice:notice,expandedIds:changedIds,returnToDocument});
    // Leave the replacement editor open until the student confirms the merged draft.
    return false;
  }
  function editPlan({base=snapshot().plan, plan=base, conflictNotice='', expandedIds=new Set(), returnToDocument}={}) {
    const {courses}=snapshot();
    let rows=structuredClone(plan.items);
    const revision=base.updatedAt, submitPlan=submission('/api/plan');
    showModal(returnToDocument?'编辑学习安排':'批量编辑','',`<form id="plan-form" novalidate>
      ${conflictNotice ? `<div class="plan-conflict" role="alert">${conflictNotice}</div>` : ''}
      <section class="plan-draft-list"><header class="section-top"><h3>安排条目</h3><button type="button" class="link-control" data-draft-add>＋ 写一条</button></header><div data-draft-rows></div></section>
      <div role="status"></div><div class="modal-actions"><button type="button" ${returnToDocument?'data-return-document':'data-close-modal'} class="ui-control ui-control--secondary">${returnToDocument?'返回文档':'取消'}</button><button type="submit" class="ui-control ui-control--primary">保存学习安排</button></div></form>`);
    const form=document.querySelector('#plan-form'), list=form.querySelector('[data-draft-rows]');
    if(returnToDocument)form.querySelector('[data-return-document]').onclick=()=>returnToDocument().catch(report);
    function readRows() {
      return [...list.children].map((node,i)=>{
        const row=rows[i], value=name=>node.querySelector('[name="'+name+'"]').value;
        if(!node.querySelector('[name=title]'))return row;
        const dueDate=value('dueDate'),courseId=value('courseId'),duration=value('duration');
        const next={...row,title:value('title').trim(),dueDate,scheduledDate:value('scheduledDate'),dateLabel:value('dateLabel').trim(),courseId,parentId:value('parentId'),done:node.querySelector('[name=done]').checked};
        if (courseId!==row.courseId) next.courseLabel='';
        if(duration!==String(row.duration??''))next.duration=duration?Number(duration):null;
        return next;
      });
    }
    function mountFields(node,task) {
      if(node.querySelector('[name=title]'))return;
      node.insertAdjacentHTML('beforeend','<div class="plan-draft-fields">'+taskFields(task,rows,courses,{expanded:Boolean(conflictNotice)})+
        '<div class="draft-item-footer"><label><input type="checkbox" name="done" '+(task.done?'checked':'')+'> 已完成</label><button type="button" data-draft-remove>移除这项安排</button></div></div>');
    }
    function renderRows(openIds=new Set()) {
      list.innerHTML=rows.map(task=>'<details class="plan-draft-item" data-draft-id="'+esc(task.id)+'" '+(openIds.has(task.id)?'open':'')+'>'+
        '<summary><span>'+esc(task.title||'新安排')+'</span><time>'+esc(task.dueDate||task.scheduledDate||task.dateLabel||'')+'</time></summary></details>').join('');
      for(const node of list.querySelectorAll('[open]'))mountFields(node,rows.find(row=>row.id===node.dataset.draftId));
    }
    renderRows(expandedIds);
    list.addEventListener('toggle',event=>{
      if(event.target.matches('.plan-draft-item[open]'))mountFields(event.target,rows.find(row=>row.id===event.target.dataset.draftId));
    },true);
    form.onclick=e=>{
      const add=e.target.closest('[data-draft-add]'), remove=e.target.closest('[data-draft-remove]');
      if(!add&&!remove)return;
      rows=readRows();
      const opened=new Set([...list.querySelectorAll('details[open]')].map(n=>n.dataset.draftId));
      if(remove){
        const id=remove.closest('[data-draft-id]').dataset.draftId, task=rows.find(t=>t.id===id);
        rows=rows.filter(t=>t.id!==id).map(t=>t.parentId===id?{...t,parentId:task.parentId}:t);
      }else{
        const id=crypto.randomUUID();rows.push({id,title:'',dueDate:'',courseId:'',parentId:'',done:false});opened.add(id);
      }
      renderRows(opened);
      if(add)list.lastElementChild.querySelector('[name=title]').focus();
    };
    form.oninput=e=>{
      const row=e.target.closest('.plan-draft-item');
      if(row && e.target.name==='title')row.querySelector('summary span').textContent=e.target.value.trim()||'新任务';
      if(row && e.target.name==='dueDate')row.querySelector('summary time').textContent=e.target.value;
    };
    formSubmit(form,async ()=>{
      const items=readRows();
      const bad=items.findIndex((t,i)=>!t.title||list.children[i].querySelector('[name=duration]')?.validity.valid===false);
      if(bad>=0){
        const node=list.children[bad];mountFields(node,items[bad]);node.open=true;node.querySelector('.task-extra').open=true;node.querySelector(items[bad].title?'[name=duration]':'[name=title]').focus();
        throw Error('请检查这项任务的内容和预计用时。');
      }
      const local={items};
      try {await submitPlan({...local,expectedUpdatedAt:revision});}
      catch(error) {return recoverPlanEdit(error,{base,local,form,returnToDocument});}
      if(returnToDocument && form.isConnected && form.closest('dialog')?.open){
        await returnToDocument();
        return false;
      }
    });
  }
  function editTask(id,scheduledDate='') {
    const {plan,courses}=snapshot(),items=plan.items || [], task=items.find(t=>t.id===id);
    if(id&&!task){render();report(Error('这项安排已移除。'));return;}
    const opener=planFocusSelector(document.activeElement);
    const row=task||{id:crypto.randomUUID(),title:'',scheduledDate,courseId:'',...selectedCourse(viewFor(snapshot()).courseFilter),parentId:''};
    const submitTask=submission('/api/plan/task');
    showModal(task?'编辑安排':'添加安排','',`<form id="task-form">${taskFields(row,items,courses,{expanded:!!scheduledDate})}<div role="status"></div><div class="modal-actions">${task?'<button type="button" class="ui-control ui-control--danger remove-task">移除</button>':''}<button type="button" data-close-modal class="ui-control ui-control--secondary">取消</button><button type="submit" class="ui-control ui-control--primary">保存安排</button></div></form>`);
    const form=document.querySelector('#task-form');form.querySelector('[name=title]').focus();
    if(opener)form.closest('dialog').addEventListener('close',()=>restoreTaskFocus(opener),{once:true});
    formSubmit(form,async values=>{
      const changed={...row,...values,id:row.id,dateLabel:values.dateLabel.trim()};
      changed.duration=values.duration?Number(values.duration):null;
      if (!values.duration && row.duration===undefined) delete changed.duration;
      if (values.courseId!==row.courseId) changed.courseLabel='';
      try { await submitTask({action:task?'edit':'add',task:changed,expectedUpdatedAt:plan.updatedAt}); }
      catch(error) {
        const edited=task ? items.map(item=>item.id===id?changed:item) : [...items,changed];
        return recoverPlanEdit(error,{base:plan,local:{...plan,items:edited},form});
      }
    });
    const remove=form.querySelector('.remove-task');
    if(remove)remove.onclick=async()=>{
      if(!confirm('移除这项待办？它的子任务会保留。'))return;
      try{await submitTask({action:'remove',task:{id},expectedUpdatedAt:plan.updatedAt});closeModal();}
      catch(error){
        const retained=items.filter(item=>item.id!==id).map(item=>item.parentId===id?{...item,parentId:task.parentId}:item);
        try {await recoverPlanEdit(error,{base:plan,local:{...plan,items:retained},form});}
        catch(failure) {form.querySelector('[role=status]').textContent=failure.message;}
      }
    };
  }
  function revealItem(id) {
    const state=snapshot(), view=viewFor(state), byId=new Map(state.plan.items.map(item=>[item.id,item]));
    if(!byId.has(id))return false;
    if(view.courseFilter && !filteredItems(state.plan.items,view.courseFilter).some(item=>item.id===id))view.courseFilter='';
    view.view='outline';
    for(let item=byId.get(id);item;item=byId.get(item.parentId)){
      view.folded.delete(item.id);
      if(item.done)view.showDone=true;
    }
    renderViewChange();
    const target=document.querySelector('.outline-list [data-edit-task="'+CSS.escape(id)+'"]');
    if(target){target.focus({preventScroll:true});target.scrollIntoView({block:'nearest'});}
    return !!target;
  }
  bindPlanCalendar(document,{getCalendar:()=>viewFor(snapshot()).calendar,render:renderViewChange});

  function startAddition(parentId='') {
    const state=snapshot(), view=viewFor(state);
    if(!view.adding || view.adding.parentId!==parentId){
      if(view.adding?.pending)return;
      const key=JSON.stringify([view.courseFilter,parentId]);
      if(view.adding?.text.trim())view.addDrafts.set(view.adding.key,view.adding);
      view.adding=view.addDrafts.get(key)||{parentId,text:'',id:crypto.randomUUID(),key};
      view.addDrafts.delete(key);
    }
    view.folded.delete(parentId);
    render();document.querySelector('#outline-new-text')?.focus();
  }
  function cancelAddition() {
    const view=viewFor(snapshot());
    if(!view.adding||view.adding.pending)return;
    const parent=view.adding.parentId;
    view.adding=null;
    render();
    const menu=parent&&document.querySelector('[data-outline-id="'+CSS.escape(parent)+'"] .outline-options summary');
    (menu||document.querySelector('[data-add-task]'))?.focus({preventScroll:true});
  }
  document.addEventListener('change',event=>{
    if(!event.target.matches('.plan-course-filter'))return;
    const view=viewFor(snapshot());
    if(view.adding?.text.trim())view.addDrafts.set(view.adding.key,view.adding);
    view.adding=null;view.courseFilter=event.target.value;renderViewChange();
  });
  document.addEventListener('input',event=>{
    if(event.target.id==='outline-new-text' && viewFor(snapshot()).adding)viewFor(snapshot()).adding.text=event.target.value;
  });
  document.addEventListener('submit',async event=>{
    if(!event.target.matches('.outline-add-form'))return;
    event.preventDefault();
    const state=snapshot(), view=viewFor(state), adding=view.adding, plan=state.plan;
    if(!adding||adding.pending||!adding.text.trim())return;
    const parent=plan.items.find(t=>t.id===adding.parentId);
    const task={id:adding.id,title:adding.text.trim(),parentId:adding.parentId,...selectedCourse(view.courseFilter||courseKey(parent||{}))};
    // Retry the same write after a lost response even if the plan version has advanced.
    const content=JSON.stringify(task);
    if(adding.content!==content){adding.request={action:'add',task,operationId:crypto.randomUUID(),expectedUpdatedAt:plan.updatedAt};adding.content=content;}
    adding.pending=true;event.target.querySelector('[type=submit]').disabled=true;event.target.querySelector('input').readOnly=true;
    try{
      await api('/api/plan/task',adding.request);view.adding=null;await refresh();render();
      document.querySelector('.outline-list [data-edit-task="'+CSS.escape(task.id)+'"]')?.focus({preventScroll:true});
    }catch(error){
      adding.pending=false;
      if(error.status===409||error.status===404){await refresh();delete adding.content;}
      render();document.querySelector('#outline-new-text')?.focus();report(error);
    }
  });
  document.addEventListener('click',async event=>{
    const menu=event.target.closest('.outline-options');
    for(const open of document.querySelectorAll('.outline-options[open]'))if(open!==menu)open.open=false;
    const b=event.target.closest('button');if(!b)return;
    if(b.matches('[data-day]')){
      heatState.key=b.dataset.day;
      const panel=b.closest('.activity-sheet');
      panel.querySelectorAll('[data-day]').forEach(c=>{c.setAttribute('aria-pressed',String(c===b));c.tabIndex=c===b?0:-1;});
      panel.querySelector('footer .heat-detail').textContent=b.getAttribute('aria-label');
    } else if(b.matches('[data-plan-view]')) {
      const v=viewFor(snapshot());v.view=b.dataset.planView;renderViewChange();
      document.querySelector('[data-plan-view="'+v.view+'"]')?.focus({preventScroll:true});
    }else if(b.matches('[data-plan-fold]')){
      const view=viewFor(snapshot()),id=b.dataset.planFold;
      if(view.folded.has(id))view.folded.delete(id);else view.folded.add(id);
      render();document.querySelector('[data-plan-fold="'+CSS.escape(id)+'"]')?.focus({preventScroll:true});
    }else if(b.matches('[data-plan-completed]')){const v=viewFor(snapshot());v.showDone=!v.showDone;renderViewChange();document.querySelector('[data-plan-completed]')?.focus({preventScroll:true});}
    else if(b.matches('[data-plan-move]')){
      const {plan}=snapshot(), id=b.dataset.item, task=plan.items.find(t=>t.id===id);
      const peers=plan.items.filter(t=>t.parentId===task?.parentId), index=peers.findIndex(t=>t.id===id), delta=b.dataset.planMove==='up'?-1:1;
      if(!peers[index+delta])return;
      const beforeId=peers[index+(delta===1?2:-1)]?.id||'';
      b.disabled=true;
      try{await save('/api/plan/task',{action:'move',task:{id,beforeId,parentId:task.parentId},expectedUpdatedAt:plan.updatedAt,operationId:crypto.randomUUID()});revealItem(id);}
      catch(error){b.disabled=false;await refresh();render();report(error);}
    }else if(b.matches('[data-cancel-plan-add]'))cancelAddition();
    else if(b.matches('[data-discuss-plan]')){if(menu)menu.open=false;try{await discuss?.(snapshot().plan.items.find(t=>t.id===b.dataset.discussPlan));}catch(error){report(error);}}
    else if(b.matches('[data-add-task],[data-parent-task]')){
      if(menu)menu.open=false;
      const view=viewFor(snapshot());
      if(view.view==='calendar')editTask(undefined,view.calendar.selected);
      else startAddition(b.dataset.parentTask);
    }else if(b.matches('[data-edit-task]')){
      editTask(b.dataset.editTask,b.closest('.plan-calendar')?viewFor(snapshot()).calendar.selected:'');
    }
    else if(b.id==='edit-plan') editPlan();
    else if(b.matches('[data-toggle-task]')){
      const opener=planFocusSelector(b);
      b.disabled=true;
      try{
        await save('/api/plan/task',{action:'toggle',task:{id:b.dataset.toggleTask,done:b.getAttribute('aria-checked')!=='true'},expectedUpdatedAt:snapshot().plan.updatedAt,operationId:crypto.randomUUID()});
        if(document.activeElement===document.body)restoreTaskFocus(opener);
      }
      catch(error){b.disabled=false;report(error);}
    }
  });
  document.addEventListener('keydown',event=>{
    if(event.key==='Escape'&&event.target.id==='outline-new-text'){
      if(!event.isComposing)cancelAddition();
      return;
    }
    if(event.key==='Escape'&&event.target.closest('.outline-options[open]')){
      const menu=event.target.closest('.outline-options');menu.open=false;menu.querySelector('summary').focus();return;
    }
    const cell=event.target.closest('[data-day]'),step={ArrowLeft:-7,ArrowRight:7,ArrowUp:-1,ArrowDown:1}[event.key];
    if(!cell||!step)return;
    event.preventDefault();
    const next=cell.closest('.heat-grid').querySelector(`[data-day="${stamp(offset(parse(cell.dataset.day),step))}"]`);
    if(next){next.focus();next.click();}
  });
  return {revealItem,editDocument:returnToDocument=>editPlan({returnToDocument})};
}
