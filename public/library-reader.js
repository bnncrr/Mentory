import {physicalPage} from './material-index.js';
import { workspaceFetch, workspaceKey } from './workspace-context.js';
import { renderReadingMarkdown } from './tutor-reader.js';

const sliceBytes = 96000;
const imageFile = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp)$/i;
const markdownFile = /\.(?:md|markdown)$/i;
const textFile = /\.(?:txt|csv|tsv|log|json|ya?ml|py|js|ts|css|html|c|cpp|java|r)$/i;
const localUrl = value => {
  if (!value) return '';
  let url;
  try { url = new URL(value, location.href); } catch { return ''; }
  return url.origin === location.origin && /^https?:$/.test(url.protocol) ? url.href : '';
};
function node(tag, className, text) {
  const result = document.createElement(tag);
  if (className) result.className = className;
  if (text !== undefined) result.textContent = text;
  return result;
}
function button(label, attribute) {
  const control = node('button', '', label);
  control.type = 'button';
  if (attribute) control.setAttribute(attribute, '');
  return control;
}
function documentKey(file, options) {
  return String(options.key || file.url || file.id || file.name);
}
function saveDownload(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = node('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export function createLibraryReader({api,onPosition}) {
  const scopes = new Map();
  let current, workspace, uid = 0;

  function createScope(scope) {
    const layout = node('div', 'lib-reader-layout');
    const catalog = node('div', 'lib-reader-catalog');
    catalog.tabIndex = -1;
    const directory = node('div', 'library');
    catalog.append(directory);
    const panel = node('aside', 'lib-reader-panel');
    panel.setAttribute('aria-label', '文件预览');
    const nav = node('div', 'lib-reader-navigation');
    const back = button('返回目录', 'data-library-directory');
    back.className = 'lib-reader-back';
    const rail = node('div', 'reader-file-tabs lib-reader-tabs');
    rail.setAttribute('role', 'tablist');
    rail.setAttribute('aria-label', '已打开的文件');
    const stack = node('div', 'lib-reader-pages');
    nav.append(back, rail);
    panel.append(nav, stack);
    layout.append(catalog, panel);
    panel.hidden = true;
    const state = {layout, directory, catalog, panel, nav, rail, stack, tabs:new Map(), active:null, storageKey:workspaceKey('library-files.'+scope)};
    state.resize = new ResizeObserver(()=>{if (state.active) reveal(state,state.active);});
    state.resize.observe(rail);
    catalog.addEventListener('scroll', () => scheduleSave(state), {passive:true});
    back.onclick = () => showCatalog(state);
    rail.addEventListener('keydown', event => {
      const trigger = event.target.closest('[role=tab]');
      if (!trigger) return;
      const tabs = [...state.tabs.values()];
      const index = tabs.findIndex(tab => tab.control === trigger);
      const movement = {ArrowLeft:(index-1+tabs.length)%tabs.length, ArrowRight:(index+1)%tabs.length, Home:0, End:tabs.length-1};
      if (Object.hasOwn(movement, event.key)) {
        event.preventDefault();
        activate(state, tabs[movement[event.key]]);
      } else if (event.key === 'Delete') {
        event.preventDefault();
        closeTab(state, tabs[index]);
      }
    });
    return state;
  }
  // Save only file identities and reading positions. The content and the actions
  // for a managed document come from the current workspace after every reload.
  function save(state) {
    clearTimeout(state.saveTimer);
    if (state.restoring) return;
    const tabs = [...state.tabs.values()].map(tab=>{
      const {name,url,id,folder} = tab.file;
      const query = tab.options.excerptQuery;
      return {key:tab.key, name,url,id,folder, displayTitle:tab.options.displayTitle, subtitle:tab.options.subtitle, baseUrl:tab.options.baseUrl || tab.file.locations?.at(-1)?.url,
        courseId:query?.get('courseId'), materialId:query?.get('id'),
        managed:tab.waiting || tab.managed, raw:tab.raw, limit:tab.limit, pdfPage:tab.pdfPage, scroll:tab.scroll};
    });
    try {
      if (!tabs.length) sessionStorage.removeItem(state.storageKey);
      else sessionStorage.setItem(state.storageKey, JSON.stringify({tabs,active:state.active?.key,
        directory:state.layout.dataset.directory==='true',catalogScroll:state.catalog.scrollTop}));
    } catch {}
  }
  function scheduleSave(state) {
    clearTimeout(state.saveTimer); state.saveTimer = setTimeout(()=>save(state),150);
  }
  window.addEventListener('pagehide',()=>{for(const state of scopes.values())save(state);});
  function restore(state) {
    let saved;
    try { saved = JSON.parse(sessionStorage.getItem(state.storageKey)); } catch {}
    if (!Array.isArray(saved?.tabs)) return;
    state.restoring = true;
    for (const item of saved.tabs) {
      if (!item?.key || !item.name || !item.url || !localUrl(item.url) || state.tabs.has(item.key)) continue;
      const file = {name:item.name,url:item.url,id:item.id,folder:item.folder};
      const options = {key:item.key,displayTitle:item.displayTitle,subtitle:item.subtitle,baseUrl:item.baseUrl && localUrl(item.baseUrl)};
      if (item.materialId) options.excerptQuery = new URLSearchParams({courseId:item.courseId || '',id:item.materialId});
      const tab = createTab(state,file,options);
      tab.waiting = Boolean(item.managed);
      tab.managed = tab.waiting;
      tab.needsDraw = true; tab.raw = !!item.raw;
      tab.pdfPage = Math.max(1,Number(item.pdfPage)||1);
      tab.scroll = Math.max(0,Number(item.scroll)||0);
      tab.limit = Math.max(sliceBytes,Number(item.limit)||sliceBytes);
      if (tab.waiting) tab.page.append(node('p','lib-reader-status','正在核对文件目录…'));
      state.tabs.set(tab.key,tab);
    }
    const active = state.tabs.get(saved.active) || state.tabs.values().next().value;
    if (active) {
      state.panel.hidden = false; state.layout.classList.add('has-documents');
      describe(state); activate(state,active,false);
      if (saved.directory) showCatalog(state,false);
      if (saved.catalogScroll) requestAnimationFrame(()=>{state.catalog.scrollTop=saved.catalogScroll;});
    }
    state.restoring = false;
  }
  function mount(view, scope) {
    const id = workspaceKey('library-files');
    if (workspace !== id) { reset(); workspace = id; }
    if (!scopes.has(scope)) {
      const state = createScope(scope);
      scopes.set(scope,state);
      view.replaceChildren(state.layout);
      restore(state);
    }
    current = scopes.get(scope);
    if (current.layout.parentElement !== view) view.replaceChildren(current.layout);
    return current.directory;
  }
  function reset() {
    for (const state of scopes.values()) {
      clearTimeout(state.saveTimer);
      state.resize.disconnect();
      for (const tab of state.tabs.values()) tab.request?.abort();
      state.layout.remove();
    }
    scopes.clear(); current = null;
  }
  function describe(state) {
    const tabs = [...state.tabs.values()];
    for (const tab of tabs) {
      const duplicate = tabs.some(other => other !== tab && other.file.name === tab.file.name);
      const suffix = tab.file.folder || tab.options.subtitle || tab.file.path;
      const label = tab.options.displayTitle || (tab.file.name + (duplicate && suffix ? ' · ' + suffix : ''));
      tab.control.textContent = label;
      tab.control.title = [tab.options.subtitle, tab.file.folder, tab.file.name].filter(Boolean).join(' / ');
      tab.dismiss.setAttribute('aria-label', '关闭 ' + label);
    }
  }
  function showCatalog(state, focus = true) {
    if(focus&&current===state)onPosition?.();
    state.layout.dataset.directory = 'true';
    save(state);
    if (focus) {
      const old = state.active?.opener;
      const target = old?.isConnected ? old : state.directory.querySelector('[data-lib-location],.lib-heading h2');
      if (target?.matches('h2')) target.tabIndex = -1;
      if (target?.getClientRects().length) target.focus({preventScroll:true});
      else state.catalog.focus({preventScroll:true});
    }
  }
  function markSelection(state) {
    const active = state.active?.key;
    for (const row of state.directory.querySelectorAll('[data-library-key]')) {
      if (row.dataset.libraryKey === active) row.setAttribute('aria-current','true');
      else row.removeAttribute('aria-current');
    }
  }
  function activate(state, tab, focus = true) {
    state.active = tab;
    state.layout.dataset.directory = 'false';
    for (const item of state.tabs.values()) {
      const active = item === tab;
      item.page.hidden = !active;
      item.control.tabIndex = active ? 0 : -1;
      item.control.setAttribute('aria-selected', String(active));
      item.group.classList.toggle('current', active);
    }
    if(focus&&current===state&&!state.restoring)onPosition?.(tab.file,tab.pdfPage);
    if (focus) tab.control.focus({preventScroll:true});
    reveal(state,tab);
    markSelection(state);
    if (tab.needsDraw && !tab.waiting) void draw(state,tab);
    save(state);
  }
  function reveal(state,tab) {
    const edge = tab.group.getBoundingClientRect(), rail = state.rail.getBoundingClientRect();
    if (rail.width) state.rail.scrollLeft += Math.min(0, edge.left - rail.left) + Math.max(0, edge.right - rail.right);
  }
  function closeTab(state, tab) {
    const tabs = [...state.tabs.values()], index = tabs.indexOf(tab);
    const next = tabs[index+1] || tabs[index-1];
    const inCatalog = state.layout.dataset.directory === 'true' && !state.stack.getClientRects().length;
    tab.request?.abort();
    state.tabs.delete(tab.key);
    tab.page.remove(); tab.group.remove();
    if (next) {
      describe(state);
      activate(state, state.active === tab ? next : state.active);
      if (inCatalog) showCatalog(state,false);
    } else {
      state.panel.hidden = true;
      state.layout.classList.remove('has-documents');
      showCatalog(state);
      state.active = null;
      markSelection(state);
    }
    save(state);
  }

  function createTab(state, file, options) {
    const key = documentKey(file, options);
    const group = node('span', 'reader-tab');
    group.setAttribute('role', 'presentation');
    const control = button(file.name), dismiss = button('×');
    control.setAttribute('role', 'tab');
    const id = 'library-file-' + (++uid);
    control.id = id + '-tab';
    control.setAttribute('aria-controls', id);
    const page = node('section', 'lib-reader-page');
    page.id = id; page.setAttribute('role', 'tabpanel');
    page.setAttribute('aria-labelledby', control.id);
    page.tabIndex = 0;
    group.append(control, dismiss);
    state.rail.append(group); state.stack.append(page);
    const tab = {key, file, options, control, dismiss, group, page, raw:false, limit:sliceBytes, pdfPage:1, scroll:0, opener:document.activeElement};
    control.onclick = () => activate(state, tab);
    dismiss.onclick = () => closeTab(state, tab);
    return tab;
  }
  async function open(file, options = {}) {
    const state = current;
    const key = documentKey(file, options);
    const existing = state.tabs.get(key);
    const tab = existing || createTab(state, file, options);
    const requested = Number(options.page);
    const page = Number.isSafeInteger(requested) && requested>0 ? Math.min(requested,file.pages || requested) : tab.pdfPage;
    const redraw = !existing || page!==tab.pdfPage || tab.waiting || tab.needsDraw || options.reload || options.revision !== tab.options.revision || options.emptyMessage !== tab.options.emptyMessage;
    if (page!==tab.pdfPage) {tab.pdfPage=page;tab.scroll=0;}
    bind(tab,file,options);
    tab.needsDraw = false;
    if (state.catalog.contains(document.activeElement)) tab.opener = document.activeElement;
    state.tabs.set(key, tab);
    state.panel.hidden = false; state.layout.classList.add('has-documents');
    describe(state); activate(state, tab);
    if (redraw) await draw(state, tab);
  }
  function bind(tab,file,options) {
    tab.options = options; tab.file = file; tab.waiting = false;
    tab.managed = Boolean(options.emptyMessage || options.renderDocument || options.formatMarkdown || options.source !== undefined || (!file.id && options.actions));
  }
  function update(file, options = {}) {
    const tab = current?.tabs.get(documentKey(file, options));
    if (!tab) return;
    const changed = tab.waiting || options.revision !== tab.options.revision || options.emptyMessage !== tab.options.emptyMessage || options.displayTitle !== tab.options.displayTitle || file.name !== tab.file.name;
    bind(tab,file,options);
    describe(current);
    if (changed && tab === current.active) return draw(current, tab);
    if (changed) tab.needsDraw = true;
  }
  function refresh(key) {
    const tab = key ? current?.tabs.get(key) : current?.active;
    if (tab) return draw(current, tab);
  }

  async function draw(state, tab) {
    tab.needsDraw = false;
    tab.request?.abort();
    const request = new AbortController(), {signal} = request;
    tab.request = request;
    const {file, options} = tab, url = localUrl(file.url);
    const heading = node('header', 'lib-reader-heading');
    heading.append(node('h2', '', options.displayTitle || file.name));
    const subtitle = options.subtitle || (file.title !== file.name && file.title);
    if (subtitle) heading.append(node('span', '', subtitle));
    const tools = node('div', 'lib-reader-tools');
    const sheet = node('div', 'lib-reader-sheet');
    const priorScroll = tab.scroll;
    tab.page.replaceChildren(heading, tools, sheet);
    sheet.addEventListener('scroll',()=>{
      if (!signal.aborted && sheet.clientHeight) {tab.scroll = sheet.scrollTop;scheduleSave(state);}
    },{passive:true});
    for (const action of options.actions || []) {
      const control = button(action.label, action.attribute);
      control.onclick = event => tab.options.actions?.find(item=>item.attribute===action.attribute && item.label===action.label)?.run(event,{page:tab.pdfPage});
      tools.append(control);
    }
    if (options.emptyMessage) {
      sheet.append(node('p', 'lib-reader-status', options.emptyMessage));
      return;
    }
    if (options.renderDocument) {
      const download = node('a', '', '下载 JSON 快照');
      download.download = file.name;
      download.href = localUrl(options.downloadUrl);
      tools.append(download);
      download.onclick = async event => {
        event.preventDefault();
        try {
          const response = await workspaceFetch(download.href);
          if (!response.ok) throw Error();
          const blob = await response.blob();
          saveDownload(blob, file.name);
        } catch {
          if (!signal.aborted) sheet.append(node('p','lib-reader-status','下载未完成，可以重新点击下载。'));
        }
      };
      sheet.setAttribute('aria-busy','true');
      sheet.append(node('p','lib-reader-status','正在读取学习安排…'));
      try {
        const response = await workspaceFetch(url,{signal});
        if (!response.ok) throw Error('未能读取学习安排。');
        const document = await response.json();
        if (!signal.aborted) {
          const article = options.renderDocument(document);
          bindLinks(article);
          sheet.replaceChildren(article);
          sheet.scrollTop = priorScroll;
        }
      } catch (error) {
        if (!signal.aborted) problem(error.message);
      } finally {
        sheet.removeAttribute('aria-busy');
      }
      return;
    }
    const isMarkdown = markdownFile.test(file.name) || options.formatMarkdown || options.source !== undefined;
    const download = node('a', '', isMarkdown ? '下载 Markdown' : '下载原件');
    download.download = file.name;
    download.href = url || '#';
    const source = async () => {
      if (typeof options.source === 'function') return options.source({signal});
      if (typeof options.source === 'string') return options.source;
      const res = await workspaceFetch(url, {signal});
      if (!res.ok) throw Error('暂时无法读取原件。');
      return res.blob();
    };
    download.onclick = async event => {
      if (!isMarkdown && url) return;
      event.preventDefault();
      try {
        const data = await source();
        if (!signal.aborted) saveDownload(data instanceof Blob ? data : new Blob([data], {type:'text/markdown;charset=utf-8'}), file.name);
      } catch {
        if (!signal.aborted) sheet.append(node('p', 'lib-reader-status', '下载未完成，可以重新点击下载。'));
      }
    };
    tools.append(download);
    sheet.setAttribute('aria-busy', 'true');
    sheet.append(node('p', 'lib-reader-status', '正在读取文件…'));
    try {
      if (isMarkdown || textFile.test(file.name)) {
        let text, total = 0;
        if (options.source !== undefined) text = String(await source());
        else {
          const res = await workspaceFetch(url, {signal, headers:{Range:'bytes=0-' + (tab.limit-1)}});
          if (!res.ok) throw Error('未能读取文件。');
          text = await res.text();
          total = Number(res.headers.get('content-range')?.split('/')[1]) || 0;
        }
        if (signal.aborted) return;
        const article = node('article', 'message-content lib-prose');
        const toggle = button('', 'data-reader-toggle');
        const render = () => {
          if (isMarkdown && !tab.raw) {
            const rendered = renderReadingMarkdown(text, options.baseUrl || file.locations?.at(-1)?.url || url || location.href);
            options.formatMarkdown?.(rendered);
            article.replaceChildren(rendered);
            bindLinks(article);
          } else article.replaceChildren(node('pre', 'lib-source', text));
          toggle.textContent = tab.raw ? '返回预览' : '查看源码';
          toggle.setAttribute('aria-pressed', String(tab.raw));
        };
        if (isMarkdown) {
          tools.insertBefore(toggle,download);
          toggle.onclick = () => {tab.raw = !tab.raw; render(); sheet.scrollTop = tab.scroll = 0; save(state);};
        }
        render();
        sheet.replaceChildren(article);
        if (!text.length && !options.formatMarkdown) sheet.append(node('p','lib-reader-status','文件内容为空。'));
        if (total > tab.limit) {
          const more = button('继续载入下文');
          more.className = 'secondary-button';
          more.onclick = () => {tab.limit += sliceBytes; void draw(state, tab);};
          const tail = node('div', 'lib-reader-more');
          tail.append(node('p', 'lib-meta', '已显示文档开头，也可以下载完整文档。'), more);
          sheet.append(tail);
        }
      } else if (imageFile.test(file.name) && url) {
        const picture = node('img', 'lib-reader-image');
        picture.src = url; picture.alt = file.name;
        picture.onload = () => {if (!signal.aborted) sheet.scrollTop = priorScroll;};
        picture.onerror = () => {if (!signal.aborted) problem('图片暂时无法显示。');};
        sheet.dataset.kind = 'image';
        sheet.replaceChildren(picture);
      } else if (/\.pdf$/i.test(file.name) && url) {
        const query = new URLSearchParams(options.excerptQuery);
        if (query.get('id')) {
          query.set('page', String(tab.pdfPage));
          const data = await api('/api/materials/page?'+query,undefined,'GET',{signal});
          if (signal.aborted) return;
          const pager = node('div', 'lib-reader-pager');
          const prev = button('‹'), next = button('›');
          prev.setAttribute('aria-label','上一页');next.setAttribute('aria-label','下一页');
          prev.disabled = data.page <= 1; next.disabled = data.page >= data.pages;
          const jump = async (step, controlIndex) => {
            tab.pdfPage = Math.min(data.pages,Math.max(1,step));
            sheet.scrollTop = tab.scroll = 0;
            if(state===current&&tab===state.active)onPosition?.(tab.file,tab.pdfPage);
            save(state);
            await draw(state, tab);
            if (state.active !== tab || !tab.page.isConnected || document.activeElement !== document.body) return;
            const controls = tab.page.querySelectorAll('.lib-reader-pager button,.lib-reader-pager input');
            const target = controls[controlIndex]?.disabled ? controls[1] : controls[controlIndex];
            target?.focus({preventScroll:true});
          };
          prev.onclick = () => jump(data.page-1,0); next.onclick = () => jump(data.page+1,2);
          const label = node('label', '', '第 '), input = node('input');
          input.type = 'number'; input.min='1';input.max=String(data.pages);input.value=String(data.page);
          input.setAttribute('aria-label','PDF 物理页码');
          input.onchange = () => {
            if (input.validity.valid && input.value) jump(input.valueAsNumber,1);
            else input.value = String(data.page);
          };
          label.append(input, document.createTextNode(' / '+data.pages+' 页'));
          pager.append(prev,label,next);tools.insertBefore(pager,download);
          const image = node('img', 'lib-reader-pdf-page');
          if (data.width && data.height) {image.width=Math.round(data.width);image.height=Math.round(data.height);}
          image.src = localUrl(data.image); image.alt = 'PDF 物理第 '+data.page+' 页';
          image.onerror = () => {if (!signal.aborted) problem('此页暂时无法显示。');};
          sheet.dataset.kind = 'pdf'; sheet.replaceChildren(image);
          if (data.text) {
            const details = node('details','lib-reader-pdf-text');
            details.append(node('summary','','本页可选文字'), node('pre','lib-source',data.text));
            sheet.append(details);
          }
        } else {
          const embed = node('iframe','lib-native-pdf');
          const original = new URL(url);
          original.hash = 'page='+tab.pdfPage;
          embed.src = original.href; embed.title = file.name;
          const link = node('a','','打开原 PDF');
          link.href = original.href; link.target = '_blank'; link.rel = 'noopener noreferrer';
          tools.insertBefore(link,download);sheet.dataset.kind = 'pdf';sheet.replaceChildren(embed);
        }
      } else {
        const query = new URLSearchParams(options.excerptQuery);
        const data = query.get('id') ? await api('/api/materials/excerpt?'+query) : {};
        if (signal.aborted) return;
        sheet.replaceChildren(data.text ? node('pre','lib-source lib-excerpt',data.text) : node('p','lib-reader-status','此格式可下载原件查看。'));
        if (data.truncated) sheet.append(node('p','lib-meta','这里显示已提取的前 5 万字，完整内容请下载原件。'));
      }
      if (!signal.aborted) sheet.scrollTop = priorScroll;
    } catch (error) {
      if (!signal.aborted) problem(error.message || '文件暂时无法预览。');
    } finally {
      sheet.removeAttribute('aria-busy');
    }
    function bindLinks(article) {
      for (const anchor of article.querySelectorAll('a[href]')) {
        anchor.target = '_blank'; anchor.rel = 'noopener noreferrer';
        anchor.addEventListener('click', e => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
          const link = new URL(anchor.href);
          if (tab.options.onLink?.(link.href, e)) { e.preventDefault(); return; }
          if (link.origin !== location.origin || !link.pathname.startsWith('/files/')) return;
          let name;
          try { name = decodeURIComponent(link.pathname.split('/').at(-1)); } catch { return; }
          if (markdownFile.test(name) || textFile.test(name) || imageFile.test(name) || /\.pdf$/i.test(name)) {
            e.preventDefault();
            const page = physicalPage(link);
            open({name, url:link.pathname+link.search}, {subtitle:options.subtitle,page});
          }
        });
      }
    }
    function problem(message) {
      const retry = button('重新读取');
      retry.className = 'link-control';retry.onclick = () => draw(state,tab);
      const status = node('div','lib-reader-status');
      status.setAttribute('role','status');
      status.append(node('p','',message),retry);sheet.replaceChildren(status);
    }
  }
  return {mount, open, update, refresh, reset, has:key=>current?.tabs.has(key) || false, showDirectory:()=>{if (current) showCatalog(current,false);},
    syncSelection:()=>{if(current)markSelection(current);},
    pending:()=>[...(current?.tabs.values() || [])].filter(tab=>tab.waiting).map(tab=>tab.file)};
}
