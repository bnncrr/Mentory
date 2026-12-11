import { escapeHtml as esc, formatTopicPreview } from './text-utils.js';
import {teacherGlyph} from './teacher-avatar.js';
import {showcase} from './showcase-mode.js';
import { workspaceKey } from './workspace-context.js';

const courseStatuses=[
  ['active','隐藏已归档'], ['all','显示全部'], ['archived','只看已归档'],
];
const matchesStatus=(course,status)=>status==='all' || Boolean(course.archived)===(status==='archived');
const courseStatusBadge='<small class="course-status-badge">已归档</small>';

export function courseAvatar(course) {
  // A course is identified by its name; the mark is a narrow book-spine rule.
  return '<span class="course-avatar course-spine" data-accent="'+esc(course.accent)+'" aria-hidden="true"></span>';
}

function memberLabel(teacher) {
  const hint=teacher.role==='group'?'群聊 · '+teacher.teacherIds.length+' 位老师':formatTopicPreview(teacher.recentTopic);
  return '<span class="member-label"><strong>'+esc(teacher.name)+'</strong>'+
    (hint?'<small title="'+esc(hint)+'">'+esc(hint)+'</small>':'')+'</span>';
}

function memberAvatar(teacher) {
  return '<span class="member-avatar" aria-hidden="true">'+teacherGlyph(teacher)+'</span>';
}

function memberAria(teacher,people){
  const same=people.filter(person=>person.name===teacher.name);
  if(same.length<2)return '';
  const index=same.findIndex(person=>person.id===teacher.id)+1;
  const topic=formatTopicPreview(teacher.recentTopic);
  return ' aria-label="'+esc(teacher.name+'，同名老师中的第 '+index+' 位'+(topic?'，'+topic:''))+'"';
}

function bindCourseScrollbar(list) {
  const frame=list.parentElement;
  const bar=frame.querySelector('.course-scrollbar');
  const thumb=bar.firstElementChild;
  let range=0, travel=0, thumbHeight=0, thumbTop=0, grabOffset=0;

  function syncPosition() {
    const fraction=range?Math.max(0,Math.min(1,list.scrollTop/range)):0;
    thumbTop=travel*fraction;
    thumb.style.transform=`translateY(${thumbTop}px)`;
    bar.setAttribute('aria-valuenow',String(Math.round(fraction*100)));
    frame.toggleAttribute('data-more-above',range>0 && list.scrollTop>1);
    frame.toggleAttribute('data-more-below',range>0 && list.scrollTop<range-1);
  }
  function measure() {
    range=list.clientHeight>0?list.scrollHeight-list.clientHeight:0;
    if(range<=1 && document.activeElement===bar){
      (list.querySelector('[data-space]')||document.getElementById('manage-courses')).focus({preventScroll:true});
    }
    bar.hidden=range<=1;
    frame.toggleAttribute('data-scrollable',!bar.hidden);
    const height=bar.clientHeight;
    // Keep small thumbs easy to grab, including in a short landscape drawer.
    const minHeight=Math.min(40,height*.6);
    thumbHeight=height?Math.max(minHeight,height*list.clientHeight/list.scrollHeight):0;
    travel=height-thumbHeight;
    thumb.style.height=thumbHeight+'px';
    syncPosition();
  }
  function moveToPointer(event) {
    if(travel<=0)return;
    list.scrollTop=(event.clientY-bar.getBoundingClientRect().top-grabOffset)*range/travel;
    syncPosition();
  }
  bar.addEventListener('pointerdown',event=>{
    if(event.button!==0||!event.isPrimary)return;
    const offset=event.clientY-bar.getBoundingClientRect().top-thumbTop;
    grabOffset=offset>=0 && offset<=thumbHeight?offset:thumbHeight/2;
    bar.focus({preventScroll:true});
    bar.setPointerCapture(event.pointerId);
    moveToPointer(event);
  });
  bar.addEventListener('pointermove',event=>{
    if(bar.hasPointerCapture(event.pointerId))moveToPointer(event);
  });
  bar.addEventListener('wheel',event=>{
    if(event.ctrlKey||!event.deltaY)return;
    const unit=event.deltaMode===1?16:event.deltaMode===2?list.clientHeight:1;
    event.preventDefault();
    list.scrollTop+=event.deltaY*unit;
  },{passive:false});
  bar.addEventListener('keydown',event=>{
    const page=Math.max(1,list.clientHeight-36);
    const shifts={ArrowDown:40,ArrowUp:-40,PageDown:page,PageUp:-page,Home:-range,End:range};
    if(!Object.hasOwn(shifts,event.key))return;
    event.preventDefault();
    list.scrollTop+=shifts[event.key];
  });
  list.addEventListener('scroll',syncPosition,{passive:true});
  new ResizeObserver(measure).observe(list);
  return measure;
}

export function createCourseSpaces({element,filter,selectTeacher,openActions,openCourseHome}) {
  let expanded=new Set(), lastActive='', latest;
  filter.innerHTML=courseStatuses.map(([value,label])=>'<option value="'+value+'">'+label+'</option>').join('');
  filter.addEventListener('change',()=>{if(latest)render(...latest);});
  const measureScroll=bindCourseScrollbar(element);
  const storageKey=()=>workspaceKey('expanded-courses');
  function remember(){
    try{localStorage.setItem(storageKey(),JSON.stringify([...expanded]));}catch{}
  }
  function restore(courses,selected){
    let saved;
    try{saved=JSON.parse(localStorage.getItem(storageKey()));}catch{}
    const first=selected?.courseId||courses.find(course=>!course.archived)?.id;
    expanded=new Set(Array.isArray(saved)?saved:first?[first]:[]);
    filter.value=showcase?'all':'active';
  }
  function reveal(courseId){
    if(courseId&&!expanded.has(courseId)){expanded.add(courseId);remember();}
  }
  function render(courses,teachers,activeId,activeCourseId){
    latest=[courses,teachers,activeId,activeCourseId];
    filter.hidden=!courses.length;
    const members=new Map();
    for(const person of teachers){
      if(!person.courseId)continue;
      if(!members.has(person.courseId))members.set(person.courseId,[]);
      members.get(person.courseId).push(person);
    }
    const content=courses.filter(course=>matchesStatus(course,filter.value)).map(course=>{
      const id=esc(course.id),name=esc(course.name),open=expanded.has(course.id);
      const people=members.get(course.id)||[];
      const homeActive=course.id===activeCourseId;
      const home='<button type="button" class="teacher-button member-row course-home-row'+(homeActive?' active':'')+'" data-course-home="'+id+'" aria-current="'+(homeActive?'page':'false')+'" aria-label="'+name+'的课堂空间" title="打开'+name+'的课堂空间">'+
        '<span class="member-avatar course-home-glyph" aria-hidden="true"><svg class="ui-glyph" viewBox="0 0 24 24"><path d="M4 10.5 12 4l8 6.5V20H4zM9 20v-6h6v6"/></svg></span>'+
        '<span class="member-label"><strong>课堂空间</strong></span></button>';
      const children=home+people.map(person=>{
        const active=person.id===activeId;
        return '<button type="button" class="teacher-button member-row'+(active?' active':'')+'" data-teacher="'+esc(person.id)+'"'+memberAria(person,people)+' aria-current="'+(active?'page':'false')+'">'+
          memberAvatar(person)+memberLabel(person)+'</button>';
      }).join('');
      return '<div class="course-space" data-accent="'+esc(course.accent)+'"><div class="space-toolbar">'+
        '<button type="button" class="space-toggle" data-space="'+id+'" aria-expanded="'+open+'" aria-controls="space-members-'+id+'" title="'+name+'">'+
        '<svg class="space-chevron ui-glyph" aria-hidden="true" viewBox="0 0 24 24"><path d="m9 5 7 7-7 7"/></svg>'+courseAvatar(course)+'<span class="space-name">'+name+'</span>'+(course.archived?courseStatusBadge:'')+'</button>'+
        '<button type="button" class="space-add" data-course-actions="'+id+'" title="课程操作" aria-haspopup="dialog" aria-label="'+name+'的课程操作"><svg class="ui-glyph" aria-hidden="true" viewBox="0 0 24 24"><path d="M4 12h1m6 0h1m6 0h1" stroke-width="3.5" stroke-linecap="round"/></svg></button>'+
        '</div><div class="space-members" role="group" aria-label="'+name+'的课堂空间与老师" id="space-members-'+id+'"'+(open?'':' hidden')+'>'+children+'</div></div>';
    }).join('');
    element.parentElement.querySelector('.course-space-empty').textContent=
      filter.value==='archived'?'暂无已归档课程':filter.value==='all'?'暂无课程':'暂无在学课程';
    if(element._rendered!==content){
      const previousFocus=document.activeElement;
      const focused=element.contains(previousFocus)?previousFocus:null;
      element.innerHTML=content;
      element._rendered=content;
      if(focused){
        for(const attr of ['data-space','data-course-actions','data-course-home','data-teacher']){
          const id=focused.getAttribute(attr);
          if(id){element.querySelector('['+attr+'="'+CSS.escape(id)+'"]')?.focus({preventScroll:true});break;}
        }
      }
      measureScroll();
    }
    if(activeId&&activeId!==lastActive){
      const current=element.querySelector('[aria-current="page"]');
      if(current?.offsetHeight){
        const row=current.getBoundingClientRect(),area=element.getBoundingClientRect();
        const padding=parseFloat(getComputedStyle(element).scrollPaddingBlockStart)||0;
        if(row.top<area.top+padding)element.scrollTop+=row.top-area.top-padding;
        else if(row.bottom>area.bottom-padding)element.scrollTop+=row.bottom-area.bottom+padding;
      }
    }
    lastActive=activeId;
  }
  element.addEventListener('click',event=>{
    const button=event.target.closest('button');
    if(!button)return;
    if(button.dataset.space){
      const id=button.dataset.space, open=!expanded.has(id);
      if(open)expanded.add(id);else expanded.delete(id);
      remember();
      button.setAttribute('aria-expanded',String(open));
      document.getElementById(button.getAttribute('aria-controls')).hidden=!open;
      element._rendered=null;
      measureScroll();
    }else if(button.dataset.courseActions)openActions(button.dataset.courseActions);
    else if(button.dataset.courseHome)openCourseHome(button.dataset.courseHome);
    else if(button.dataset.teacher)selectTeacher(button.dataset.teacher);
  });
  return {restore,reveal,render};
}

export function createCourseDirectory({courses,teachers,showModal,closeModal,selectTeacher,changeArchive,renameCourse,deleteCourse,report}) {
  let status='active', selectCourseHome;
  const modal=document.querySelector('#modal');
  function open({openCourseHome}={}){
    selectCourseHome=openCourseHome;
    status='active';
    showModal(selectCourseHome?'选择课程':'管理课程','',
      '<div class="course-directory"><input class="lib-search" type="search" aria-label="搜索课程" placeholder="搜索课程名称" autofocus>'+
      '<div class="directory-tabs" role="group" aria-label="课程状态">'+courseStatuses.map(([value,label])=>
        '<button type="button" data-course-status="'+value+'">'+label+' <small></small></button>').join('')+'</div>'+
      '<div class="directory-scroll"><div class="directory-results"></div></div></div>');
    const root=modal.querySelector('.course-directory');
    sync();
    root.querySelector('input').addEventListener('input',()=>{root.querySelector('.directory-scroll').scrollTop=0;sync();});
    root.addEventListener('click',async event=>{
      const button=event.target.closest('button');
      if(!button)return;
      if(button.hasAttribute('data-course-status')||button.hasAttribute('data-other-status')){
        status=button.dataset.courseStatus||button.dataset.otherStatus;
        root.querySelector('.directory-scroll').scrollTop=0;
        sync();
        root.querySelector('[aria-pressed="true"]').focus();
        return;
      }
      if(button.dataset.directoryTeacher){
        closeModal();
        try{await selectTeacher(button.dataset.directoryTeacher);}catch(error){report(error);}
        return;
      }
      const course=courses().find(c=>c.id===button.dataset.courseId);
      if(!course)return;
      try{
        if(button.hasAttribute('data-rename-course')){renameCourse?.(course);return;}
        if(button.hasAttribute('data-delete-course')){deleteCourse?.(course);return;}
        if(button.hasAttribute('data-open-course')){
          if(selectCourseHome){closeModal();await selectCourseHome(course.id);return;}
          if(teachers().filter(person=>person.courseId===course.id).length>1){
            root.dataset.openMembers=root.dataset.openMembers===course.id?'':course.id;
            sync();return;
          }
          closeModal();
          await selectTeacher(course.teacherId);
        }else if(button.hasAttribute('data-set-archive')){
          button.disabled=true;
          await changeArchive(course.id,button.dataset.setArchive==='true');
          if(modal.open && root.isConnected && !root.contains(document.activeElement))root.querySelector('input').focus();
        }
      }catch(error){report(error);if(button.isConnected)button.disabled=false;}
    });
  }
  function sync(){
    const root=modal.open && modal.querySelector('.course-directory');
    if(!root)return;
    const query=root.querySelector('input').value.trim().toLocaleLowerCase();
    const matching=courses().filter(course=>course.name.toLocaleLowerCase().includes(query));
    const shown=matching.filter(course=>matchesStatus(course,status));
    for(const button of root.querySelectorAll('[data-course-status]')){
      const choice=button.dataset.courseStatus;
      button.setAttribute('aria-pressed',String(status===choice));
      button.querySelector('small').textContent=matching.filter(course=>matchesStatus(course,choice)).length;
    }
    const html=shown.map(course=>{
      const name=esc(course.name),id=esc(course.id);
      const people=teachers().filter(person=>person.courseId===course.id);
      const multiple=!selectCourseHome&&people.length>1, open=root.dataset.openMembers===course.id;
      return '<div class="directory-entry"><div class="directory-row"><button type="button" data-open-course data-course-id="'+id+'" aria-label="打开'+name+(selectCourseHome?'课堂空间':'课堂')+'"'+(multiple?' aria-expanded="'+open+'"':'')+'>'+
        courseAvatar(course)+'<span>'+name+'</span>'+(course.archived?courseStatusBadge:'')+'</button>'+
        '<div class="directory-management">'+(!selectCourseHome?
          '<button type="button" class="directory-action" data-rename-course data-course-id="'+id+'" aria-label="重命名'+name+'">重命名</button>':'')+
        '<button type="button" class="directory-action" data-set-archive="'+String(!course.archived)+'" data-course-id="'+id+'" aria-label="'+(course.archived?'恢复':'归档')+name+'">'+(course.archived?'恢复':'归档')+'</button>'+(!selectCourseHome?
          '<button type="button" class="directory-action management-danger" data-delete-course data-course-id="'+id+'" aria-label="永久删除'+name+'">删除</button>':'')+'</div></div>'+
        (multiple&&open?'<div class="directory-members">'+people.map(person=>'<button type="button" data-directory-teacher="'+esc(person.id)+'"'+memberAria(person,people)+'>'+memberAvatar(person)+memberLabel(person)+'</button>').join('')+'</div>':'')+'</div>';
    }).join('');
    const other=matching.length-shown.length;
    const empty= '<div class="directory-empty">'+(query?'没有找到匹配的课程。':status==='archived'?'还没有归档课程。':status==='all'?'目前没有课程。':'目前没有在学课程。')+
      (other?'<button type="button" data-other-status="all">显示全部课程（'+matching.length+'）</button>':'')+'</div>';
    const results=root.querySelector('.directory-results');
    const next=html||empty;
    if(results._rendered===next)return;
    const focus=document.activeElement;
    const id=focus?.dataset.courseId;
    const action=focus?.hasAttribute('data-set-archive')?'data-set-archive':'data-open-course';
    results.innerHTML=next;results._rendered=next;
    if(id){
      const target=results.querySelector('['+action+'][data-course-id="'+CSS.escape(id)+'"]')||root.querySelector('input');
      target.focus({preventScroll:true});
    }
  }
  return {open,sync};
}

export function groupForm({course,members,showModal,closeModal,addTeacher,create,openChat,draft={},editing=false}){
  const selected=draft.ids||members.slice(0,2).map(t=>t.id);
  const defaultName=course.name+'讨论';
  const requestId=draft.requestId||crypto.randomUUID();
  const names=new Map();
  for(const teacher of members)names.set(teacher.name,(names.get(teacher.name)??0)+1);
  const seen=new Map();
  const rows=members.map(t=>{
    const ordinal=(seen.get(t.name)??0)+1;
    seen.set(t.name,ordinal);
    const label=names.get(t.name)>1?t.name+' · '+ordinal+' 号':t.name;
    return '<label class="group-choice" data-member-search="'+esc((label+' '+(t.description??'')+' '+(t.recentTopic??'')).normalize('NFKC').toLowerCase())+
      '"><input name="teacherIds" type="checkbox" value="'+esc(t.id)+'"'+(selected.includes(t.id)?' checked':'')+'>'+
      memberAvatar(t)+memberLabel({...t,name:label})+'</label>';
  }).join('');
  showModal(editing?'编辑课程群':'创建群聊',course.name,
    '<form id="group-form"><label class="field">群聊名称<input name="name" maxlength="80" required autofocus value="'+esc(draft.name??defaultName)+'"></label>'+
    '<label class="field">搜索老师<input name="memberSearch" type="search" autocomplete="off"></label>'+
    '<fieldset><legend>选择一起讨论的老师</legend>'+rows+'<p data-no-matches hidden>没有符合搜索条件的老师。</p></fieldset>'+
    '<div class="group-roster-foot"><small data-count></small>'+(addTeacher?'<button type="button" class="text-button" data-invite>添加课程老师</button>':'')+'</div>'+
    '<div class="modal-actions"><button class="secondary-button" type="button" data-close-modal>取消</button><button class="primary-button" type="submit">'+(editing?'保存群聊':'创建群聊')+'</button></div>'+
    '<p class="form-status" role="status"></p></form>');
  const form=document.querySelector('#group-form'),submit=form.querySelector('[type=submit]'),status=form.querySelector('[role=status]');
  const ids=()=>new FormData(form).getAll('teacherIds');
  function sync(){
    const chosen=ids();
    const query=form.elements.memberSearch.value.trim().normalize('NFKC').toLowerCase();
    let matches=0;
    for(const row of form.querySelectorAll('[data-member-search]')){
      row.hidden=!row.dataset.memberSearch.includes(query);
      if(!row.hidden)matches++;
    }
    form.querySelector('[data-no-matches]').hidden=matches>0||!query;
    form.querySelector('[data-count]').textContent=members.length<2?'再添加一位老师就能建群。':chosen.length+' 位已选，至少选择两位老师。';
    submit.disabled=chosen.length<2||!form.elements.name.value.trim();
  }
  sync();form.oninput=sync;
  if(addTeacher)form.querySelector('[data-invite]').onclick=()=>addTeacher({name:form.elements.name.value,ids:ids(),requestId});
  form.onsubmit=async event=>{
    event.preventDefault();if(submit.disabled)return;
    const data={name:form.elements.name.value.trim(),teacherIds:ids(),clientRequestId:requestId};
    submit.disabled=true;
    try{
      const group=await create(data);
      if(!form.isConnected||!document.querySelector('#modal').open)return;
      closeModal();await openChat(group.id);
    }catch(error){if(form.isConnected){status.textContent=error.message;sync();}}
  };
}
