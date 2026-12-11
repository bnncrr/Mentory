import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs/promises';
import path from 'node:path';

export function isMentoryHealth(value) {
  return value?.ok === true && value.appId === 'mentory';
}

export async function readWorkspaceId(directory) {
  try {
    const value=JSON.parse(await fs.readFile(path.join(directory,'state.json'),'utf8'));
    if(!value || typeof value!=='object' || Array.isArray(value) ||
      value.workspaceId!=null && (typeof value.workspaceId!=='string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value.workspaceId)))
      throw Error('Invalid workspace identity');
    return value.workspaceId ?? null;
  } catch(error) {
    if(error.code==='ENOENT')return null;
    throw Object.assign(new Error('无法读取目标学习空间的编号。请检查或恢复 state.json。',{cause:error}),
      {code:'WORKSPACE_STATE_INVALID'});
  }
}

function hasWorkspace(response,expected) {
  return !!expected && response.headers.get('X-Mentory-Workspace')===expected;
}
function differentWorkspace(url) {
  return Object.assign(new Error(`${url} 上的 Mentory 正在使用另一个学习空间，或无法核对目标空间。请检查 MENTORY_DATA_DIR 或更改 MENTORY_PORT。`),
    {code:'WORKSPACE_ID_CONFLICT'});
}

// Only a refused loopback connection means a launcher can try starting a service.
export async function checkMentory(url, { retryClosedConnection = false, expectedWorkspaceId, workspaceDirectory } = {}) {
  let response, health;
  try {
    response = await fetch(url + '/api/health', { redirect: 'manual', signal: AbortSignal.timeout(2000) });
    health = await response.json();
  } catch (error) {
    const code = error.cause?.code;
    if (code === 'ECONNREFUSED') return false;
    // A restart can close a pooled connection before the headers or JSON arrive.
    if (retryClosedConnection && ['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE'].includes(code)) return false;
    if (!response) throw Error(`无法确认 ${url} 的服务身份，请检查本机端口或更改 MENTORY_PORT。`, { cause: error });
  }
  if (!response?.ok || !isMentoryHealth(health))
    throw Error(`${url} 已有服务响应，但无法确认为 Mentory。请检查端口或更改 MENTORY_PORT。`);
  if (expectedWorkspaceId!==undefined && !hasWorkspace(response,expectedWorkspaceId))throw differentWorkspace(url);
  if (workspaceDirectory!==undefined) {
    // A restored copy can carry the same logical workspace ID.
    const sameDirectory=await (async()=>{
      const state=await fetch(url+'/api/state?summary=1',{redirect:'manual',signal:AbortSignal.timeout(2000)});
      if(!state.ok || !hasWorkspace(state,expectedWorkspaceId))return false;
      const info=await state.json();
      const advisor=info.teachers?.find(teacher=>teacher.id==='advisor' && teacher.role==='advisor');
      if(info.workspace?.id!==expectedWorkspaceId || typeof advisor?.workDir!=='string' || !path.isAbsolute(advisor.workDir))return false;
      const [opened,target]=await Promise.all([fs.realpath(path.dirname(advisor.workDir)),fs.realpath(workspaceDirectory)]);
      return opened===target;
    })().catch(()=>false);
    if(!sameDirectory)throw differentWorkspace(url);
  }
  return true;
}

export async function waitForMentory(url) {
  const until = Date.now() + 15000;
  while (!(await checkMentory(url, { retryClosedConnection:true }))) {
    if (Date.now() >= until) throw Error('Mentory 启动超时，请用 systemctl --user status mentory 检查。');
    await delay(200);
  }
}
