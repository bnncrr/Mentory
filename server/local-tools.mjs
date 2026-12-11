import {access} from 'node:fs/promises';
import {constants} from 'node:fs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import {ROOT} from './config.mjs';

const exec=promisify(execFile);
export const nativeToolsRoot=path.join(ROOT,'.runtime','native');
export const readerTools=['pdftotext','pdfinfo','pdftoppm','pdfimages','unzip'];
const localNames=new Set([...readerTools,'uv']);

async function executable(file) {
  return access(file,constants.X_OK).then(()=>true,()=>false);
}

export async function findLocalTool(name,{env=process.env,verify=false}={}) {
  if(!localNames.has(name))throw Error('未登记的本机工具。');
  const candidates=[];
  const executableName=process.platform==='win32'?name+'.exe':name;
  const systemPath=env.PATH??Object.entries(env).find(([key])=>key.toUpperCase()==='PATH')?.[1]??'';
  for(const dir of systemPath.split(path.delimiter).filter(Boolean)){
    const file=path.resolve(dir.replace(/^"|"$/g,''),executableName);
    if(await executable(file))candidates.push({file,source:'system',env});
  }
  if(process.platform==='linux'){
    const file=path.join(nativeToolsRoot,name==='uv'?'bin':'debian/usr/bin',name);
    if(await executable(file))candidates.push({file,source:'mentory',
      env:name.startsWith('pdf')?{...env,LD_LIBRARY_PATH:path.join(nativeToolsRoot,'debian/usr/lib/x86_64-linux-gnu')}:env});
  }
  if(!verify)return candidates[0]??null;
  let reason;
  for(const candidate of candidates){
    try{
      await exec(candidate.file,[name==='uv'?'--version':'-v'],{timeout:10000,env:candidate.env});
      return candidate;
    }catch(error){reason??=error;}
  }
  if(reason)throw Error(name+' 无法运行。'+String(reason.stderr||reason.message).slice(0,240));
  return null;
}

export async function runLocalTool(name,args,options={}) {
  const {input,...execOptions}=options;
  const tool=await findLocalTool(name,{env:execOptions.env,verify:true});
  if(!tool)throw Object.assign(Error('缺少 '+name+'。请安装对应本机工具并加入 PATH。'),{code:'ENOENT'});
  const result=exec(tool.file,args,{...execOptions,env:tool.env});
  if(input!==undefined){
    result.child.stdin.on('error',()=>{});
    result.child.stdin.end(input);
  }
  return result;
}

export async function probeLocalTool(name) {
  const tool=await findLocalTool(name,{verify:true});
  if(!tool)throw Error('找不到 '+name+'。');
  return tool.source;
}
