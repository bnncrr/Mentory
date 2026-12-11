import fs from 'node:fs/promises';
import path from 'node:path';
import { configuration } from '../server/config.mjs';
import { restoreConnections, readConnectionKey } from '../server/connections.mjs';
import { missingAgreementHeading } from '../server/agreement-files.mjs';
import { dataBearingWorkspace } from '../server/workspace-state.mjs';
import {probeLocalTool,readerTools} from '../server/local-tools.mjs';
import {verifyChromium,verifyOffice,verifyPackages} from './install-verify.mjs';
import {verifyDefaultModels} from './install-models.mjs';

const workspaceArg=process.argv.indexOf('--workspace');
const workspace=workspaceArg>=0?process.argv[workspaceArg+1]:'';
if(!workspace||workspace.startsWith('--')){
  console.error('用法：node scripts/doctor.mjs --workspace <数据目录> [--json]');
  process.exit(2);
}
const json=process.argv.includes('--json');
const config=Object.assign(configuration(),{dataDir:path.resolve(workspace)});
let failed=false;
const results=[];
async function check(label,fn,required=true){
  try {
    const detail=await fn();
    results.push({label,ok:true,required,detail:detail??''});
    if(!json)console.log(`✓ ${label}${detail?`：${detail}`:''}`);
  } catch(error) {
    if(required)failed=true;
    const detail=String(error.message).replace(/sk\x2d[A-Za-z0-9_-]+/g,'[已隐藏]').slice(0,300);
    results.push({label,ok:false,required,detail});
    if(!json)console.log(`${required?'✗':'○ 可选项尚未就绪'} ${label}：${detail}`);
  }
}
async function readState() {
  const raw=await fs.readFile(path.join(config.dataDir,'state.json'),'utf8').catch(error=>{
    if(error.code!=='ENOENT')throw error;
    return null;
  });
  if(raw!==null){
    const state=JSON.parse(raw);
    if(state?.schemaVersion!==3)throw Error('请选择新建的学习空间。');
    return state;
  }
  const existing=await dataBearingWorkspace(config.dataDir);
  if(existing.length)throw Object.assign(new Error(`state.json 缺失但空间已有数据：${existing.join('、')}`),{code:'WORKSPACE_STATE_MISSING'});
  return null;
}
await check('Node.js',()=>{if(+process.versions.node.split('.')[0]<24)throw Error('需要Node 24+');return process.version;});
await check('应用依赖',async()=>{await import('@openmaic/generation');await import('katex');const plugin=await import('../.runtime/openmaic/lib/index.js');if(plugin.name!=='dsh-openmaic')throw Error('找不到锁定的 OpenMAIC 插件');return 'OpenMAIC 教学插件、generation 与 KaTeX';});
await check('DS Bot / DSH版本',async()=>{for(const [name,version] of [['ds-bot','0.3.8'],['@deepseek-ai/dsh','0.2.2-rc.1'],['@deepseek-ai/dsh-agent','0.2.2-rc.1'],['@deepseek-ai/dsh-llm','0.2.2-rc.1'],['@deepseek-ai/dsh-tools','0.2.2-rc.1']]){const p=JSON.parse(await fs.readFile(path.join(config.root,'.runtime/node_modules',name,'package.json'),'utf8'));if(p.version!==version)throw Error(`${name}实际版本${p.version}，预期${version}`);}return '锁定版本一致';});
await check('npm 锁定依赖',async()=>{
  for(const sub of ['', '.runtime', '.tools'])await verifyPackages(path.join(config.root,sub));
  return '应用、运行时、工具';
});
await check('Playwright Chromium',()=>verifyChromium(config.root));
await check('Office 环境',()=>verifyOffice(config.root));
await check('资料读取工具',async()=>{
  const entries=await Promise.all(readerTools.map(async name=>name+' ('+await probeLocalTool(name)+')'));
  return entries.join('、');
});
await check('默认本地语音模型',async()=>{
  const report=await verifyDefaultModels(config);
  return report.speech+' / '+report.tts;
},false);
const state=await readState().catch(error=>error);
await check('state.json / 数据目录',async()=>{
  if(state instanceof Error)throw state;
  if(!state)return '尚无 state.json（首次启动后生成）';
  return config.dataDir+'（只读检查）';
});
await check('Mentory 当前模型连接的凭据（不显示值）',async()=>{
  if(state instanceof Error)throw state;
  restoreConnections(config,state?.config||{});
  const key=await readConnectionKey(config);
  return key?'服务端可读取':'本机免密连接';
},false);
await check('课程/老师文件布局',async()=>{
  if(state instanceof Error)throw state;
  if(!state)return '尚无 state.json（首次启动后生成）';
  const root=await fs.realpath(config.dataDir);
  const courseDirs=new Map();
  const missing=[];
  const segment=value=>typeof value==='string' && value!=='.' && value!=='..' && /^[^/\\\0]+$/.test(value);
  async function checkFiles(dir, label, files){
    const start=missing.length;
    if(await fs.realpath(dir).catch(error=>{if(error.code==='ENOENT')return null;throw error;})!==dir){
      missing.push(`${label} 缺少有效的目录`);
      return false;
    }
    for(const name of files){
      const file=path.join(dir,name);
      const real=await fs.realpath(file).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
      if(real!==file || !(await fs.stat(file)).isFile())missing.push(`${label} 缺 ${name}`);
    }
    return missing.length===start;
  }
  for(const course of state.courses){
    if(!segment(course.directoryName)){
      missing.push(`${course.name} 的目录名无效`);
      continue;
    }
    const dir=path.join(root,course.directoryName);
    courseDirs.set(course.id,dir);
    if(await checkFiles(dir,course.name,['AGENTS.md','INDEX.md','LEARNING.md'])){
      const heading=missingAgreementHeading('course',await fs.readFile(path.join(dir,'AGENTS.md'),'utf8'));
      if(heading)missing.push(`${course.name} 缺标题 ${heading}`);
    }
  }
  for(const teacher of state.teachers){
    const courseDir=courseDirs.get(teacher.courseId);
    if(teacher.courseId && (!courseDir || !segment(teacher.id))){
      missing.push(`${teacher.name} 的课程或老师目录无效`);
      continue;
    }
    const dir=teacher.courseId?path.join(courseDir,'teachers',teacher.id):path.join(root,'headteacher');
    const files=['AGENTS.md','skills/onboarding/SKILL.md','skills/teaching/SKILL.md'];
    if(teacher.courseId || teacher.docsSeededAt)files.push('identity.md');
    await checkFiles(dir,teacher.name,files);
  }
  if(missing.length)throw Error(missing.slice(0,12).join('；'));
  return `${state.courses.length} 门课程，${state.teachers.length} 位老师，目录和必要文件齐全`;
});
if(json)console.log(JSON.stringify({ok:!failed,workspace:config.dataDir,checks:results},null,2));
if(failed)process.exitCode=1;
