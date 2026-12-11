function bindLearningNavigation(narrow) {
  const sidebar = document.querySelector('#sidebar');
  const main = document.querySelector('#main');
  const toggle = document.querySelector('#menu-toggle');
  const dismiss = document.querySelector('#nav-dismiss');
  const key = 'mindalong.navigation-collapsed';
  let collapsed = false;
  let drawerOpen = false;
  let videoCollapsed = null;
  try { collapsed = localStorage.getItem(key) === 'true'; } catch {}

  function sync() {
    const visible = narrow.matches ? drawerOpen : !(videoCollapsed ?? collapsed);
    const focusInSidebar = sidebar.contains(document.activeElement);
    main.inert = narrow.matches && drawerOpen;
    sidebar.hidden = !narrow.matches && !visible;
    sidebar.inert = !visible;
    sidebar.classList.toggle('open', narrow.matches && drawerOpen);
    toggle.setAttribute('aria-expanded', String(visible));
    const label = visible ? '收起学习导航' : '打开学习导航';
    toggle.setAttribute('aria-label', label);
    toggle.title = label;
    if (!visible && focusInSidebar) toggle.focus({preventScroll:true});
  }
  function closeDrawer() {
    if (!drawerOpen) return;
    drawerOpen = false;
    sync();
    toggle.focus({preventScroll:true});
  }
  toggle.addEventListener('click', () => {
    if (!narrow.matches) {
      if (videoCollapsed !== null) videoCollapsed = !videoCollapsed;
      else {
        collapsed = !collapsed;
        try { localStorage.setItem(key, String(collapsed)); } catch {}
      }
      sync();
      return;
    }
    drawerOpen = true;
    sync();
    const active = sidebar.querySelector('[aria-current="page"]');
    const visibleActive = active?.closest('[hidden]')
      ? active.closest('.course-space')?.querySelector('[data-space]') : active;
    const target = visibleActive || sidebar.querySelector('[data-view].active') || sidebar.querySelector('[data-teacher]') || dismiss;
    target.focus();
  });
  dismiss.addEventListener('click', closeDrawer);
  document.querySelector('#nav-scrim').addEventListener('click', closeDrawer);
  sidebar.addEventListener('keydown', event => {
    if (drawerOpen && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeDrawer();
    }
  });
  narrow.addEventListener('change', () => { drawerOpen = false; sync(); });
  sync();
  return {
    closeDrawer,
    setVideo(active) {
      if (active === (videoCollapsed !== null)) return;
      videoCollapsed = active ? true : null;
      if (active) drawerOpen = false;
      sync();
    },
  };
}

// Both panes stay laid out on phones so sending a message captures the actual board.
export function bindWorkspaceLayout({isAdvisor, isGroup, fitBoard, keepSide}) {
  const workspace = document.querySelector('#workspace');
  const divider = document.querySelector('#pane-divider');
  const chat = document.querySelector('#chat-panel');
  const board = document.querySelector('#board-panel');
  const topbar = document.querySelector('.topbar');
  const modes = document.querySelector('#course-modes');
  const advisorModes = document.querySelector('#advisor-modes');
  const expand = document.querySelector('#board-expand');
  const overview = document.querySelector('#advisor-panel');
  const tabs = document.querySelector('#mobile-panes');
  const chatTab = document.querySelector('#mobile-chat');
  const sideTab = document.querySelector('#mobile-jump');
  const narrow = matchMedia('(max-width: 760px)');
  const navigation = bindLearningNavigation(narrow);
  const ratioKey = 'mindalong.chat-width';
  let ratio = null;
  let videoRatio = null;
  try {
    const saved = parseFloat(localStorage.getItem(ratioKey));
    if (Number.isFinite(saved)) ratio = saved;
  } catch {}
  let dragging = null;
  let showingChat = true, wasMobile = false;
  let view = 'chat';
  let classroomKey=null, surface='board', expanded=false, focusReturn;
  const focusState=()=> (expanded?'focus-':'split-')+surface;
  const preferredRatio=()=>surface==='video' ? videoRatio ?? 28 : ratio ?? 48;

  function setSplit(value, save = false) {
    const width = workspace.clientWidth || 1000;
    const min = Math.min(42, Math.max(25, 28000/width));
    const max = Math.max(min, Math.min(64, 100 - 32500/width));
    const effective = Math.max(min, Math.min(max, value));
    workspace.style.setProperty('--chat-width', effective + '%');
    topbar.style.setProperty('--chat-width', effective + '%');
    divider.setAttribute('aria-valuemin', Math.ceil(min));
    divider.setAttribute('aria-valuemax', Math.floor(max));
    divider.setAttribute('aria-valuenow', Math.round(effective));
    divider.setAttribute('aria-valuetext', '对话占 ' + Math.round(effective) + '%');
    if (save) {
      if (surface==='video') videoRatio = effective;
      else {
        ratio = effective;
        try { localStorage.setItem(ratioKey, ratio); } catch {}
      }
    }
  }
  function position(event) {
    const rect = workspace.getBoundingClientRect();
    return (event.clientX - rect.left) * 100 / rect.width;
  }
  function resetSplit() {
    if (surface==='video') videoRatio=null;
    else {
      ratio=null;
      try { localStorage.removeItem(ratioKey); } catch {}
    }
    setSplit(preferredRatio());
  }
  divider.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    dragging = event.pointerId;
    divider.setPointerCapture(dragging);
    workspace.classList.add('resizing');
    event.preventDefault();
    divider.focus({preventScroll:true});
  });
  divider.addEventListener('pointermove', event => {
    if (event.pointerId === dragging) setSplit(position(event));
  });
  divider.addEventListener('pointerup', event => {
    if (event.pointerId === dragging) setSplit(position(event), true);
  });
  divider.addEventListener('lostpointercapture', () => {
    dragging = null;
    workspace.classList.remove('resizing');
    setSplit(preferredRatio());
  });
  divider.addEventListener('keydown', event => {
    if(event.key==='Enter'){
      event.preventDefault();
      resetSplit();
      return;
    }
    const current = parseFloat(workspace.style.getPropertyValue('--chat-width')) || preferredRatio();
    const values = {ArrowLeft:current - 3, ArrowRight:current + 3, Home:25, End:64};
    if (!Object.hasOwn(values, event.key)) return;
    event.preventDefault();
    setSplit(values[event.key], true);
  });
  divider.addEventListener('dblclick', resetSplit);
  new ResizeObserver(()=>sync()).observe(workspace);
  // The header stays mounted while a different lesson's workspace is loading.
  // Keep its mode actions subject to the same lock as the content they open.
  const syncModeLock=()=>{modes.inert=workspace.inert;advisorModes.inert=workspace.inert;};
  new MutationObserver(syncModeLock).observe(workspace,{attributes:true,attributeFilter:['inert']});
  syncModeLock();

  function sync(nextView = view) {
    if(nextView!=='chat' || board.hidden)expanded=false;
    view = nextView;
    const standalone=view==='video';
    const video=(view==='chat'||standalone) && !board.hidden && surface==='video';
    navigation.setVideo(video);
    workspace.toggleAttribute('data-video-only',standalone);
    chat.hidden=divider.hidden=standalone;
    const courseToolbar=!modes.hidden && !isAdvisor() && !isGroup();
    const compactCourse=!narrow.matches && courseToolbar && workspace.clientWidth>0 && workspace.clientWidth<820;
    workspace.toggleAttribute('data-compact-course',compactCourse);
    const mobile=(narrow.matches || compactCourse) && view==='chat' && (!isGroup() || !board.hidden);
    if(mobile && !wasMobile && courseToolbar && !video && !keepSide?.()){
      showingChat=true;
      expanded=false;
    }
    wasMobile=mobile;
    topbar.classList.toggle('compact-course-header',courseToolbar && (mobile || narrow.matches));
    if(!mobile && !workspace.hidden && dragging===null)setSplit(preferredRatio());
    workspace.dataset.layout=focusState();
    const label=expanded?'退出全屏':surface==='video'?'全屏播放视频课堂':
      board.classList.contains('reading')?'展开资料':'展开黑板';
    expand.setAttribute('aria-expanded',String(expanded));
    expand.setAttribute('aria-label',label);
    expand.title=label;
    const videoExpand=board.querySelector('.classroom-host-expand');
    if(videoExpand)videoExpand.textContent=expanded?'分栏查看私教':'聚焦视频课堂';
    workspace.toggleAttribute('data-classroom-drawer',narrow.matches && mobile && Boolean(classroomKey));
    tabs.hidden = !mobile || courseToolbar || expanded;
    chatTab.hidden = !mobile;
    // The existing advisor/group switcher still owns both panes outside a course.
    const chatTabParent=courseToolbar?modes:tabs;
    if(chatTab.parentNode!==chatTabParent)chatTabParent.prepend(chatTab);
    if(isGroup()&&board.hidden)showingChat=true;
    const chatVisible=!standalone && showingChat && !expanded;
    workspace.dataset.mobilePane = chatVisible ? 'chat' : 'side';
    chat.inert = expanded || mobile && !chatVisible;
    board.inert = mobile && chatVisible;
    overview.inert = expanded || mobile && chatVisible;
    divider.inert=expanded;
    chatTab.setAttribute('aria-pressed', String(chatVisible));
    for(const [selector,key] of [['[data-reader-close]','board'],['#open-reader','materials'],['#open-course-video','classroom']]){
      const selected=modes.dataset.surface===key && !(courseToolbar && mobile && chatVisible);
      modes.querySelector(selector).setAttribute('aria-pressed',String(selected));
    }
    sideTab.hidden=isAdvisor() && !advisorModes.hidden;
    sideTab.setAttribute('aria-pressed', String(!chatVisible));
    const overviewVisible=isAdvisor()&&board.hidden;
    sideTab.setAttribute('aria-controls', overviewVisible?'advisor-panel':'board-panel');
    sideTab.textContent = overviewVisible ? '总览'
      : board.classList.contains('reading') ? '资料'
      : surface==='video' ? '视频' : '板书';
  }
  function setClassroom(key) {
    classroomKey=key;
  }
  function setSurface(next) {
    if(next!==surface){
      unfocus({restore:false});
      videoRatio=null;
    }
    surface=next;
  }
  function focus(next=surface) {
    if(view!=='chat' || board.hidden || next!==surface || expanded)return;
    focusReturn=document.activeElement;
    expanded=true;
    sync();
    if(surface==='video'){
      const videoExpand=board.querySelector('.classroom-host-expand');
      if(videoExpand?.getClientRects().length)videoExpand.focus({preventScroll:true});
    }else expand.focus({preventScroll:true});
    requestAnimationFrame(fitBoard);
  }
  function unfocus({restore=true}={}) {
    if(!expanded)return false;
    expanded=false;
    sync();
    if(restore && focusReturn?.isConnected)focusReturn.focus({preventScroll:true});
    focusReturn=null;
    requestAnimationFrame(fitBoard);
    return true;
  }
  function show(pane) {
    if(pane==='chat')unfocus({restore:false});
    showingChat = pane === 'chat';
    sync();
    requestAnimationFrame(fitBoard);
  }
  chatTab.onclick = () => show('chat');
  sideTab.onclick = () => show('side');
  chat.addEventListener('keydown',event=>{
    if (event.key!=='Escape' || !workspace.hasAttribute('data-classroom-drawer')) return;
    event.preventDefault();
    show('side');
    (modes.hidden?sideTab:modes.querySelector('[aria-pressed="true"]:not(#mobile-chat)'))?.focus({preventScroll:true});
  });
  narrow.addEventListener('change', () => { sync(); requestAnimationFrame(fitBoard); });
  sync();
  return {sync,show,closeDrawer:navigation.closeDrawer,setClassroom,setSurface,focus,unfocus,focusState};
}
