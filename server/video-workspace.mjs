import fs from 'node:fs/promises';
import path from 'node:path';
import {BOOTSTRAP_MARKER,dataBearingWorkspace,missingStateError} from './workspace-state.mjs';

// The old release and this release can be run with different data directories.
// Leave the original bytes intact even when the wrong directory is selected.
export async function assertVideoWorkspace(dataDir) {
  let raw;
  try { raw=await fs.readFile(path.join(dataDir,'state.json'),'utf8'); }
  catch(error) {
    if(error.code!=='ENOENT')throw error;
    const existing=await dataBearingWorkspace(dataDir);
    const bootstrapping=await fs.stat(path.join(dataDir,BOOTSTRAP_MARKER)).then(stat=>stat.isFile(),()=>false);
    if(existing.length&&!bootstrapping)throw missingStateError(dataDir,existing);
    return;
  }
  const saved=JSON.parse(raw);
  if(saved.schemaVersion!==3)
    throw Object.assign(new Error('请为当前版本新建学习空间。'),{status:409,code:'WORKSPACE_FORMAT'});
}
