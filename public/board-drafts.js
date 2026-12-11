import {BoardRenderer, activePage, clone, escapeHtml, uid} from './board.js';
import {workspaceKey} from './workspace-context.js';
import {boardPageTitle} from './text-utils.js';

const databaseName = 'mentory-board-drafts';
const collection = 'copies';
let database;
function openDatabase() {
  if (!database) database = new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(collection);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(Error('暂时无法读取本机保存的笔迹。'));
  }).catch(error => { database = null; throw error; });
  return database;
}

async function stored(mode, action) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(collection, mode);
    const result = action(transaction.objectStore(collection));
    transaction.oncomplete = () => resolve(result.result);
    transaction.onabort = () => reject(transaction.error);
  });
}

const prefix = teacherId => workspaceKey('board-copy.' + (teacherId ? encodeURIComponent(teacherId) + '.' : ''));
export const newBoardDraftKey = teacherId => prefix(teacherId) + uid('copy');
export const readBoardDraft = key => stored('readonly', store => store.get(key));

export async function writeBoardDraft(key, record) {
  await stored('readwrite', store => store.put(record, key));
}
export async function removeBoardDraft(key, revision) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(collection, 'readwrite');
    const store = transaction.objectStore(collection);
    const read = store.get(key);
    read.onsuccess = () => {
      if (read.result?.revision === revision) store.delete(key);
    };
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error);
  });
}

function listStoredBoardDrafts(keyPrefix) {
  return stored('readonly', store => store.getAll(IDBKeyRange.bound(keyPrefix, keyPrefix + '\uffff')));
}

export function claimBoardDraft(key) {
  // Every live editor has its own key. A classmate tab may inspect it, and a
  // reloaded document can recover it once the preceding editor releases it.
  return new Promise((resolve, reject) => {
    void navigator.locks.request(key, {ifAvailable:true}, lock => {
      if (!lock) return resolve(null);
      return new Promise(release => resolve(release));
    }).catch(reject);
  });
}

export function classroomBoardDrafts(teacherId) {
  return listStoredBoardDrafts(prefix(teacherId));
}

function readableBoardDraft(record) {
  return Number.isInteger(record?.baseVersion) && Array.isArray(record?.board?.pages) &&
    record.board.pages.length > 0 && Boolean(activePage(record.board)?.id);
}

function equal(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && equal(a[key], b[key]));
}

const extendsInk = (base, next) => Array.isArray(base) && Array.isArray(next) &&
  base.length <= next.length && base.every((stroke, i) => equal(stroke, next[i]));

export function mergeBoardDraft(base, draft, latest) {
  if (!base?.pages || !draft?.pages || !latest?.pages || base.pages.length !== draft.pages.length) return null;
  const {pages:basePages, version:baseVersion, updatedAt:baseUpdated, currentPageId:basePage, ...baseMetadata} = base;
  const {pages:draftPages, version:draftVersion, updatedAt:draftUpdated, currentPageId:draftPage, ...draftMetadata} = draft;
  if (!equal(baseMetadata, draftMetadata)) return null;
  const merged = clone(latest);
  let hasStrokes = false;
  for (const [index, original] of basePages.entries()) {
    const {ink:originalInk,teacherAppendOnly:originalFreeze,...originalPaper} = original;
    const {ink:draftInk,teacherAppendOnly:draftFreeze,...draftPaper} = draftPages[index];
    if (!equal(originalPaper, draftPaper) || !extendsInk(originalInk, draftInk)) return null;
    const pending = draftInk.slice(originalInk.length);
    if (!pending.length && (!draftFreeze || originalFreeze)) continue;
    hasStrokes = true;
    const current = merged.pages.find(page => page.id === original.id);
    if (!current) return null;
    const {ink:currentInk,teacherAppendOnly:currentFreeze,...currentPaper} = current;
    // Pens use absolute paper coordinates. Any change to the original page
    // content, dimensions, or previously drawn ink could change the meaning.
    if (!equal(originalPaper, currentPaper) || !extendsInk(originalInk, currentInk)) return null;
    if(draftFreeze || originalFreeze || currentFreeze)current.teacherAppendOnly=true;
    const originalIds = new Set(originalInk.map(stroke => stroke.id));
    const seen = new Set();
    for (const stroke of pending) {
      if (typeof stroke.id !== 'string' || !stroke.id || stroke.author !== 'student' ||
          originalIds.has(stroke.id) || seen.has(stroke.id)) return null;
      seen.add(stroke.id);
      const prior = currentInk.find(item => item.id === stroke.id);
      if (prior && !equal(prior, stroke)) return null;
      if (!prior) currentInk.push(clone(stroke));
    }
  }
  return hasStrokes ? merged : null;
}

export function changedDraftPages(record) {
  const changed = record.board.pages.filter(page => !equal(page,
    record.base?.pages.find(old => old.id === page.id)));
  return changed.length ? changed : [activePage(record.board)];
}

export function boardCopyPages(record, identity) {
  return changedDraftPages(record).map(original => {
    const page = clone(original);
    const tag = 'recovered-' + identity + '-' + original.id;
    const blockIds = new Map((page.blocks || []).map(block => [block.id, tag + '-' + block.id]));
    page.id = tag;
    page.title = '本机草稿 · ' + (page.title || '黑板');
    for (const block of page.blocks || []) {
      block.id = blockIds.get(block.id);
    }
    for (const mark of [...(page.ink || []), ...(page.notes || [])]) {
      for (const target of [...(mark.anchor?.targets || []), ...(mark.anchor?.drawnTargets || [])]) {
        if (blockIds.has(target.blockId)) target.blockId = blockIds.get(target.blockId);
      }
    }
    return page;
  });
}

export function appendBoardCopy(latest, copies) {
  const newPages = [];
  for (const page of copies) {
    const existing = latest.pages.find(current => current.id === page.id);
    if (!existing) newPages.push(page);
    else if (!equal(existing, page)) throw Error('先前恢复的黑板页已经改动，可以下载原笔迹副本。');
  }
  if (latest.pages.length + newPages.length > 100) throw Error('当前黑板页数已满，可以下载这份笔迹。');
  return {...latest, pages:[...latest.pages, ...newPages]};
}

export async function copyIdentity(record) {
  const bytes = new TextEncoder().encode(record.key + '\n' + (record.raw || record.revision));
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(n => n.toString(16).padStart(2,'0')).join('').slice(0,32);
}

export function openBoardDrafts({records, current, canEdit, restore}) {
  const trigger=document.activeElement;
  const dialog = document.createElement('dialog');
  dialog.className = 'board-history board-draft-dialog';
  dialog.setAttribute('aria-labelledby','board-draft-title');
  dialog.innerHTML = `<header class="history-header">
    <h2 id="board-draft-title">找回未保存的笔迹</h2>
    <button type="button" class="modal-close" data-dismiss aria-label="关闭笔迹预览">×</button>
  </header>
  <div class="history-toolbar">
    <div class="history-pages"><label for="board-draft-choice">笔迹</label><select id="board-draft-choice"></select></div>
    <div class="history-pages"><label for="board-draft-page">预览页</label><select id="board-draft-page"></select></div>
    <div class="board-draft-actions">
      <button type="button" class="ui-control ui-control--primary" data-merge>合并到原页</button>
      <button type="button" class="ui-control ui-control--secondary" data-copy>复制到新黑板页</button>
      <a class="ui-control ui-control--quiet" data-download download="Mentory-黑板笔迹.json">下载笔迹副本</a>
    </div>
  </div>
  <p class="history-status" role="status"></p>
  <div class="history-viewport" tabindex="0" aria-label="黑板笔迹预览区"><div class="history-paper"><div class="history-host"></div></div></div>`;
  const find = selector => dialog.querySelector(selector);
  const choices = find('#board-draft-choice'), pages = find('#board-draft-page');
  const viewport = find('.history-viewport'), paper = find('.history-paper'), host = find('.history-host');
  const status = find('.history-status'), merge = find('[data-merge]'), copy = find('[data-copy]');
  const download = find('[data-download]');
  const identify = record => {
    const date = new Date(record.at);
    const when = Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN') : '';
    const source=record.volatile?'此标签页暂存':'本机标签页保存';
    return [source,when,boardPageTitle(activePage(record.board))].filter(Boolean).join(' · ');
  };

  let renderer, downloadUrl, working = false;
  function layout() {
    if (!renderer?.surface) return;
    const scale = Math.min(1, viewport.clientWidth / renderer.page.width);
    if (!scale) return;
    renderer.setScale(scale);
    paper.style.width = Math.round(renderer.page.width * scale) + 'px';
    paper.style.height = Math.ceil(renderer.surface.offsetHeight * scale) + 'px';
  }
  const observer = new ResizeObserver(layout);
  observer.observe(viewport);

  function preview() {
    const record = records[Number(choices.value)];
    renderer?.destroy();
    renderer = new BoardRenderer(host, {readOnly:true, snapshot:true, onResize:layout});
    const page = record.board.pages[Number(pages.value)];
    renderer.render({...record.board,currentPageId:page.id});
    viewport.scrollTo(0, 0);
    layout();
  }
  function updateActions(message) {
    const record = records[Number(choices.value)];
    const compatible = Boolean(mergeBoardDraft(record.base, record.board, current()));
    merge.disabled = working || record.volatile || !compatible || !canEdit();
    copy.disabled = working || record.volatile || !canEdit();
    status.textContent = message ?? (record.volatile
      ? '浏览器暂时无法保存这份笔迹。请保持原标签页打开，或先下载笔迹副本。'
      : compatible
      ? '这些新增笔迹可以合并到原页。也可以复制到新黑板页。'
      : '这份笔迹无法和原页合并。可以复制到新黑板页，或下载副本。');
  }
  function selectDraft() {
    const record = records[Number(choices.value)];
    pages.innerHTML = record.board.pages.map((page, i) =>
      `<option value="${i}">${escapeHtml(boardPageTitle(page,'黑板 ' + (i + 1)))}</option>`).join('');
    pages.value = String(record.board.pages.indexOf(activePage(record.board)));
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    const {key, raw, revision, volatile, ...exported} = record;
    downloadUrl = URL.createObjectURL(new Blob([JSON.stringify(exported, null, 2)], {type:'application/json'}));
    download.href = downloadUrl;
    preview();
    updateActions();
  }
  async function apply(mode) {
    const record = records[Number(choices.value)];
    working = true;
    choices.disabled = true;
    updateActions('正在保存黑板…');
    try {
      await restore(record, mode);
      dialog.close();
    } catch (error) {
      updateActions(error.message);
    } finally {
      working = false;
      choices.disabled = false;
      if (dialog.open) updateActions(status.textContent);
    }
  }

  choices.innerHTML = records.map((record, i) => `<option value="${i}">${escapeHtml(identify(record))}</option>`).join('');
  choices.onchange = selectDraft;
  pages.onchange = preview;
  merge.onclick = () => void apply('merge');
  copy.onclick = () => void apply('copy');
  find('[data-dismiss]').onclick = () => { if (!working) dialog.close(); };
  dialog.addEventListener('cancel', event => { if (working) event.preventDefault(); });
  dialog.addEventListener('close', () => {
    observer.disconnect();
    renderer?.destroy();
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    dialog.remove();
    if(trigger?.isConnected&&!trigger.hidden)trigger.focus({preventScroll:true});
    else document.querySelector('#board-page-select:not([hidden])')?.focus({preventScroll:true});
  }, {once:true});
  document.body.append(dialog);
  dialog.showModal();
  selectDraft();
  choices.focus({preventScroll:true});
}
