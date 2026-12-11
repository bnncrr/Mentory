import { promises as fs } from 'node:fs';
import path from 'node:path';

export const BOOTSTRAP_MARKER = '.bootstrap-in-progress';

// A workspace is data-bearing when it contains something a fresh install would
// not have. Do not use createStore.init() here: init projects files and writes
// state, which would destroy the evidence this guard is meant to protect.
export async function dataBearingWorkspace(dataDir) {
  const entries=await fs.readdir(dataDir,{withFileTypes:true}).catch(error=>{
    if(error.code==='ENOENT')return [];
    throw error;
  });
  const runtimeSettings=new Set(['speech-settings.json','classroom-tts.json']);
  return entries.filter(entry=>!runtimeSettings.has(entry.name) && (!entry.name.startsWith('.') || entry.name==='.model-keys'))
    .map(entry=>entry.name+(entry.isDirectory()?'/':''));
}

export function missingStateError(dataDir, found) {
  return Object.assign(new Error(
    `学习空间里已有数据，但 state.json 缺失（发现：${found.join('、')}）。请保留并恢复备份，不要直接新建空间：${path.join(dataDir, 'state.json')}`
  ), {status:409, code:'WORKSPACE_STATE_MISSING'});
}
