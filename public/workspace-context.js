import {showcase, showcaseFetch} from './showcase-mode.js';

// Keep a tab bound to the space from which its teacher, form and board were loaded.
let workspaceId = '';
export let changingWorkspace = false;

export function workspaceKey(suffix) {
  if (!workspaceId) throw Error('正在打开学习空间。');
  return 'mindalong.space.' + workspaceId + '.' + suffix;
}

export function checkWorkspace(id) {
  if (!workspaceId || !id || id === workspaceId) return;
  if (!changingWorkspace) {
    changingWorkspace = true;
    history.replaceState(null, '', location.pathname + location.search);
    location.reload();
  }
  throw Error('已切换学习空间，正在重新打开。');
}

export function enterWorkspace(workspace) {
  checkWorkspace(workspace.id);
  if (workspaceId) return false;
  workspaceId = workspace.id;
  return true;
}

export async function workspaceFetch(input, init={}) {
  if (showcase) return showcaseFetch(input,init);
  const method=(init.method || 'GET').toUpperCase();
  if (changingWorkspace || !workspaceId && method !== 'GET') throw Error('正在打开学习空间，请稍候。');
  const headers = new Headers(init.headers);
  if (workspaceId) headers.set('X-Mentory-Workspace', workspaceId);
  const response = await fetch(input,{...init,headers});
  checkWorkspace(response.headers.get('X-Mentory-Workspace'));
  return response;
}
