import {showcase} from './showcase-mode.js';
import {BoardRenderer} from './board.js';
import {boardPageTitle} from './text-utils.js';
import {boardReferenceFormulaTargets,boardReferenceHash} from './board-reference.js';
import {locateBoardPassage,revealBoardPassage} from './board-passage.js';

const capturePath = /^\/files\/submissions\/([a-z0-9-]+)\.png$/i;
const clampZoom = scale => Math.min(3, Math.max(.15, scale));

export function openBoardHistory({api, teacherId, messageId, submission, imageUrl, createdAt, reference, onDismiss, onClose}) {
  const dialog = document.createElement('dialog');
  dialog.className = 'board-history';
  dialog.setAttribute('aria-labelledby','board-history-title');
  dialog.innerHTML = `<header class="history-header">
    <div><h2 id="board-history-title">${reference?'提问时引用的板书':'当时的板书'}</h2><time hidden></time></div>
    <button type="button" class="modal-close" data-dismiss aria-label="关闭历史板书"><svg class="ui-glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="m7 7 10 10M17 7 7 17"/></svg></button>
  </header>
  <div class="history-toolbar" hidden>
    <div class="history-modes" role="group" aria-label="查看方式">
      <button type="button" data-mode="board" aria-pressed="true">完整板书</button><button type="button" data-mode="image" aria-pressed="false">发送时的画面</button>
    </div>
    <div class="history-pages" role="group" aria-label="历史板书翻页">
      <button type="button" data-prev aria-label="上一页">‹</button><select aria-label="选择历史板书页"></select><button type="button" data-next aria-label="下一页">›</button>
    </div>
    <div class="history-zoom" role="group" aria-label="板书大小">
      <button type="button" data-less aria-label="缩小">−</button><select data-zoom aria-label="板书缩放"><option value="fit">适宽</option><option value=".5">50%</option><option value=".75">75%</option><option value="1">100%</option><option value="1.5">150%</option><option value="2">200%</option><option value="3">300%</option><option hidden value="custom"></option></select><button type="button" data-more aria-label="放大">＋</button>
    </div>
  </div>
  <div class="history-status" role="status">正在读取这次提交…</div>
  <div class="history-viewport" tabindex="0" aria-label="历史板书阅读区" hidden><div class="history-paper"><div class="history-host"></div></div></div>`;
  const find = selector => dialog.querySelector(selector);
  const viewport = find('.history-viewport'), paper = find('.history-paper'), host = find('.history-host');
  const select = find('.history-pages select'), zoomSelect = find('[data-zoom]'), status = find('.history-status');
  let renderer, saved, image, mode, pageIndex, zoom, scale = 1, boardPosition, observer, confirmedReference;
  let passageHighlight;
  let loadAttempt = 0;
  const showTime = value => {
    const date = new Date(value);
    const time = find('time');
    if (!value || !Number.isFinite(date.getTime())) return;
    time.dateTime = date.toISOString();
    time.textContent = date.toLocaleString('zh-CN',{year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
    time.hidden = false;
  };
  function layout() {
    const source = mode === 'board' ? renderer?.surface : image;
    const width = mode === 'board' ? renderer?.page.width : image?.naturalWidth;
    const height = mode === 'board' ? source?.offsetHeight : image?.naturalHeight;
    if (!source || !width || !height || !viewport.clientWidth) return;
    scale = zoom ?? Math.min(1, viewport.clientWidth / width);
    if (mode === 'board') renderer.setScale(scale);
    else source.style.transform = `scale(${scale})`;
    paper.style.width = Math.round(width * scale) + 'px';
    paper.style.height = Math.ceil(height * scale) + 'px';
    const choice = zoom == null ? zoomSelect.options[0] : [...zoomSelect.options].find(option => Number(option.value) === zoom);
    const custom = zoomSelect.options[zoomSelect.options.length - 1];
    custom.textContent = Math.round(scale * 100) + '%';
    zoomSelect.value = choice?.value ?? custom.value;
    find('[data-less]').disabled = scale <= .15;
    find('[data-more]').disabled = scale >= 3;
  }
  function resize(next) {
    const originX = (viewport.scrollLeft + viewport.clientWidth / 2) / scale;
    const originY = viewport.scrollTop / scale;
    zoom = next;
    layout();
    viewport.scrollTo(Math.max(0, originX * scale - viewport.clientWidth / 2), originY * scale);
  }
  function showReadingsWarning(differences=[]) {
    if(!differences.length){status.hidden=true;return;}
    status.textContent='有几处教具的读数与提交时不同，以你当时提交的为准。';
    status.hidden=false;
  }
  function showTarget(target, focus) {
    viewport.scrollTop+=target.getBoundingClientRect().top-viewport.getBoundingClientRect().top-20;
    if(focus){
      const destination=target instanceof Range ? target.startContainer.parentElement.closest('.board-block') : target;
      if(destination){destination.tabIndex=-1;destination.focus({preventScroll:true});}
    }
  }
  function clearPassageHighlight() {
    if(passageHighlight&&CSS.highlights?.get('board-reference-passage')===passageHighlight)
      CSS.highlights.delete('board-reference-passage');
    passageHighlight=undefined;
  }
  function showMode(next, position) {
    if (!dialog.open) return;
    if (mode === 'board') boardPosition = {x:viewport.scrollLeft / scale, y:viewport.scrollTop / scale, zoom};
    renderer?.destroy();
    clearPassageHighlight();
    renderer = null;
    image = null;
    host.replaceChildren();
    mode = next;
    zoom = position?.zoom ?? null;
    for (const b of dialog.querySelectorAll('[data-mode]')) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
    find('.history-pages').hidden = mode !== 'board';
    viewport.hidden = false;
    let target, missingReference='', initialReferenceTop;
    if (mode === 'board') {
      status.hidden = true;
      const page = saved.board.pages[pageIndex];
      renderer = new BoardRenderer(host, {readOnly:!showcase, snapshot:!showcase, onResize:layout});
      renderer.render({...saved.board, pages:[page], currentPageId:page.id});
      if(confirmedReference?.pageId===page.id){
        const wrap=[...renderer.surface.querySelector('.board-blocks').children]
          .find(element=>element.dataset.blockId===confirmedReference.blockId);
        if(confirmedReference.passage){
          const range=wrap&&locateBoardPassage(wrap,confirmedReference.passage);
          if(range){
            revealBoardPassage(wrap,range);
            target=range;
            if(CSS.highlights){
              passageHighlight=new Highlight(range);
              CSS.highlights.set('board-reference-passage',passageHighlight);
            }
            else wrap.classList.add('board-reference-target');
          }else missingReference='原选文暂时无法定位。仍可查看当时保存的题页。';
        }else if(confirmedReference.formula){
          const block=page.blocks.find(b=>b.id===confirmedReference.blockId);
          const {ordinal,tex}=confirmedReference.formula;
          target=wrap&&boardReferenceFormulaTargets(block,wrap)
            .find(({formula})=>formula.ordinal===ordinal&&formula.tex===tex)?.element;
          target?.classList.add('board-reference-formula-target');
          if(!target)missingReference='原公式暂时无法定位。仍可查看当时保存的题页。';
        }else{
          target=wrap;
          target?.classList.add('board-reference-target');
        }
      }
      if (!page.ink?.length && !page.notes?.length && !page.blocks?.length) {
        const empty = host.querySelector('.board-empty p');
        if (empty) empty.textContent = '这次发送时，这一页还是空白。';
      }
      showReadingsWarning(saved.snapshotWidgetMismatches?.filter(item=>item.pageId===page.id));
      if(missingReference){status.hidden=false;status.textContent=missingReference;}
      const active=renderer;
      void active.ready().then(()=>{
        if(active!==renderer)return;
        // Images or a widget above the target can finish laying out after the
        // first scroll. Let the reader take over once they change position.
        if(initialReferenceTop!==undefined&&Math.abs(viewport.scrollTop-initialReferenceTop)<1)showTarget(target,false);
        return active.compareSubmittedReadings(page);
      }).then(differences=>{
        if(active===renderer && differences && !missingReference)showReadingsWarning(differences);
      }).catch(()=>{});
      select.value = String(pageIndex);
      find('[data-prev]').disabled = pageIndex === 0;
      find('[data-next]').disabled = pageIndex === saved.board.pages.length - 1;
      layout();
    } else {
      if(saved.board)showReadingsWarning(saved.snapshotWidgetMismatches);
      image = new Image();
      image.className = 'snapshot-preview';
      image.alt = '学生发送消息时可见的黑板区域';
      image.onload = layout;
      image.onerror = event => {
        if (event.target !== image || !dialog.open) return;
        status.hidden = false; status.textContent = '发送时的图片暂时无法读取。';
      };
      image.src = saved.imageUrl;
      host.append(image);
    }
    viewport.scrollTo((position?.x || 0) * scale, (position?.y || 0) * scale);
    if(target&&position?.revealReference){
      showTarget(target,true);
      initialReferenceTop=viewport.scrollTop;
    }
  }
  async function showHistory(data, warning='', ticket=loadAttempt) {
    let referencePage=-1;
    if(reference){
      referencePage=data.board?.pages?.findIndex(page=>page.id===reference.pageId)??-1;
      const block=data.board?.pages?.[referencePage]?.blocks?.find(block=>block.id===reference.blockId);
      const available=block&&await boardReferenceHash(block)===reference.sourceHash;
      if(!dialog.open||ticket!==loadAttempt)return;
      if(available)confirmedReference=reference;
      else{
        data={...data,board:null};
        warning='这次提问的原步骤暂时无法读取。'+(data.imageUrl?'仍可查看发送时的画面。':'');
      }
    }
    saved = data;
    const pages = saved.board?.pages;
    const hasPages = Array.isArray(pages) && pages.length > 0;
    if (!hasPages && !saved.imageUrl) {
      status.textContent = warning || '这条消息没有可查看的板书。';
      return;
    }
    status.textContent = warning || (hasPages ? '' : '这条历史记录保存了发送时可见的画面。');
    status.hidden = !status.textContent;
    find('.history-toolbar').hidden = false;
    find('.history-modes').hidden = !hasPages || !saved.imageUrl;
    showTime(createdAt || saved.createdAt);
    if (hasPages) {
      select.replaceChildren(...pages.map((p,i) => new Option((i + 1) + ' / ' + pages.length + '　' + boardPageTitle(p,'板书'), String(i))));
      pageIndex = confirmedReference ? referencePage : Math.max(0, pages.findIndex(page => page.id === (saved.pageId || saved.board.currentPageId)));
      const originalScale = saved.captureScale || 1;
      showMode('board', confirmedReference ? {revealReference:true} : {x:(saved.viewport?.scrollX || 0) / originalScale, y:(saved.viewport?.scrollY || 0) / originalScale});
    } else showMode('image');
  }
  async function load() {
    const ticket = ++loadAttempt;
    const directBoard = submission?.board;
    const capture = capturePath.exec(imageUrl)?.[1] || submission?.id;
    const route = teacherId && messageId
      ? '/api/teachers/' + encodeURIComponent(teacherId) + '/messages/' + encodeURIComponent(messageId) + '/board'
      : capture && '/api/submissions/' + encodeURIComponent(capture) + '/board';
    try {
      if (directBoard?.pages?.length) return await showHistory({...submission, board:directBoard, imageUrl:imageUrl||submission?.imageUrl},'',ticket);
      if (!route) return await showHistory({imageUrl},'',ticket);
      const data = await api(route);
      if (dialog.open && ticket === loadAttempt) await showHistory({...data, imageUrl:data.imageUrl || imageUrl},'',ticket);
    } catch (error) {
      if (!dialog.open || ticket !== loadAttempt) return;
      const hasFallback = Boolean(imageUrl);
      await showHistory({imageUrl}, hasFallback && error.status === 404 ? '' : '完整板书暂时无法读取。',ticket);
      if (error.status !== 404) {
        const retry = document.createElement('button');
        retry.type = 'button'; retry.textContent = '重试'; retry.onclick = () => {retry.disabled = true;void load();};
        status.append(' ', retry);
      }
    }
  }
  zoomSelect.onchange = () => resize(zoomSelect.value === 'fit' ? null : Number(zoomSelect.value));
  select.onchange = () => { pageIndex = Number(select.value);showMode('board'); };
  const dismiss=onDismiss||(()=>dialog.close());
  if(onDismiss)dialog.addEventListener('cancel',event=>{event.preventDefault();dismiss();});
  dialog.addEventListener('click', ev => {
    const button = ev.target.closest('button');
    if (ev.target === dialog || button?.hasAttribute('data-dismiss')) return dismiss();
    if (!button || button.disabled) return;
    if (button.dataset.mode && button.dataset.mode !== mode) {
      showMode(button.dataset.mode, button.dataset.mode === 'board' ? boardPosition : null);
    } else if (button.hasAttribute('data-prev') || button.hasAttribute('data-next')) {
      pageIndex += button.hasAttribute('data-prev') ? -1 : 1;
      showMode('board');
    } else if (button.hasAttribute('data-less')) resize(clampZoom(scale / 1.25));
    else if (button.hasAttribute('data-more')) resize(clampZoom(scale * 1.25));
  });
  dialog.addEventListener('close', () => {
    observer?.disconnect();
    renderer?.destroy();
    clearPassageHighlight();
    dialog.remove();
    onClose?.();
  }, {once:true});
  document.body.append(dialog);
  showTime(createdAt);
  dialog.showModal();
  observer = new ResizeObserver(layout);
  observer.observe(viewport);
  void load();
  return dialog;
}
