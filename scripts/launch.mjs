import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {configuration,safeError} from '../server/config.mjs';
import {assertVideoWorkspace} from '../server/video-workspace.mjs';
import {checkMentory,readWorkspaceId} from './service-health.mjs';

const exec=promisify(execFile);
async function openBrowser(url,{signal}={}) {
  try {await exec('xdg-open',[url],{timeout:10000,signal});}
  catch {if(!signal?.aborted)console.log(`请在浏览器打开 ${url}`);}
}

try {
  const config=configuration();
  const expectedWorkspaceId=await readWorkspaceId(config.dataDir);
  await assertVideoWorkspace(config.dataDir);
  const url=`http://${config.host}:${config.port}`;
  if(config.port!==0 && await checkMentory(url,{expectedWorkspaceId,workspaceDirectory:config.dataDir})) {
    console.log(`Mentory 已在运行：${url}`);
    await openBrowser(url);
  } else {
    const {runMentory}=await import('../server/index.mjs');
    await runMentory(config,{onReady:openBrowser});
  }
} catch(error) {
  console.error(`Mentory 未启动：${safeError(error)}`);
  process.exitCode=1;
}
