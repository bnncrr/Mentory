import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,open,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';

export async function captureChild(command,args,options={}) {
  const dir=await mkdtemp(path.join(tmpdir(),'mentory-capture-'));
  const handles=[];
  try{
    for(const name of ['stdout','stderr'])handles.push(await open(path.join(dir,name),'w'));
    const child=spawn(command,args,{...options,stdio:['ignore',...handles.map(handle=>handle.fd)]});
    const [code,signal]=await once(child,'close');
    const [stdout,stderr]=await Promise.all(['stdout','stderr'].map(name=>readFile(path.join(dir,name),'utf8')));
    return {code,signal,stdout,stderr};
  }finally{
    await Promise.all(handles.map(handle=>handle.close()));
    await rm(dir,{recursive:true,force:true});
  }
}
