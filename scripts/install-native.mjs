import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {findLocalTool,nativeToolsRoot,probeLocalTool,readerTools,runLocalTool} from '../server/local-tools.mjs';

const exec=promisify(execFile);
const debian='https://deb.debian.org/debian/pool/main/';
const pdfAssets=[
  ['p/poppler/poppler-utils_25.03.0-5+deb13u4_amd64.deb',213460,'7b5bb3607e7fa078e002420d4e5129d7b83c5684ca6f88d229a40af3e76a7b02'],
  ['p/poppler/libpoppler147_25.03.0-5+deb13u4_amd64.deb',2036064,'2466115f6d92266415f53c5fb88348d980710880bae888d96d6e3cc3a0a1ed3b'],
];
const zipAssets=[
  ['u/unzip/unzip_6.0-29+deb13u1_amd64.deb',172916,'fc11f8736bdec6fc46a6864f75bce0c8206a790df37dbcab5ddb25b1bf0f58f0'],
];
const uvUrl='https://files.pythonhosted.org/packages/5c/43/0688ff5142934238f2812e348f4a24e09b57d48bfb38dd8f850325a0d9de/uv-0.13.6-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64.whl';
const uvDigest='22759b8895e1103578de6fb4cd27e94b4399d021023378d29f01333717751fba';
const commands=[...readerTools,'uv'];

async function matchesDebian() {
  if(process.platform!=='linux'||process.arch!=='x64')return false;
  const text=await fs.readFile('/etc/os-release','utf8').catch(()=>'');
  return /^ID="?debian"?$/m.test(text)&&/^VERSION_ID="?13"?$/m.test(text);
}

async function verifiedDownload(url,target,max,digest,exact=false) {
  const res=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(120000)});
  if(!res.ok||!res.body)throw Error('工具下载失败，HTTP '+res.status);
  const handle=await fs.open(target,'wx',0o600);
  const hash=createHash('sha256');
  let size=0;
  try{
    for await(const chunk of res.body){
      size+=chunk.length;
      if(size>max)throw Error('下载文件超过锁定大小。');
      hash.update(chunk);
      await handle.writeFile(chunk);
    }
  }finally{await handle.close();}
  if((exact&&size!==max)||hash.digest('hex')!==digest)throw Error('本机工具与锁定校验值不一致。');
}

export async function nativeToolPlan() {
  const selected=await Promise.all(commands.map(async name=>[name,await findLocalTool(name,{verify:true}).catch(()=>null)]));
  const missing=selected.filter(([,tool])=>!tool).map(([name])=>name);
  if(missing.length && !(await matchesDebian()))
    throw Error('此系统缺少 '+missing.join('、')+'。已锁定的项目内补齐适用于 Debian 13 amd64。');
  if(missing.some(name=>name!=='uv')){
    await exec('dpkg-deb',['--version'],{timeout:5000}).catch(()=>{throw Error('补齐 PDF 或压缩工具需要 Debian 的 dpkg-deb。');});
  }
  return missing;
}

export async function installNativeTools() {
  const missing=await nativeToolPlan();
  if(!missing.length)return [];
  await fs.mkdir(nativeToolsRoot,{recursive:true,mode:0o700});
  const stage=await fs.mkdtemp(path.join(nativeToolsRoot,'.install-'));
  try{
    const debs=[...(missing.some(name=>name.startsWith('pdf'))?pdfAssets:[]),
      ...(missing.includes('unzip')?zipAssets:[])];
    for(const [relative,size,hash] of debs){
      const archive=path.join(stage,path.basename(relative));
      await verifiedDownload(debian+relative,archive,size,hash,true);
      await exec('dpkg-deb',['-x',archive,path.join(stage,'debian')],{timeout:30000});
    }
    if(debs.length){
      // The verified archives are already extracted privately. Publish the
      // known paths without touching system binaries or user tools.
      const target=path.join(nativeToolsRoot,'debian'),fresh=path.join(stage,'debian');
      const old=path.join(stage,'old');
      let had=false;
      try{
        await fs.rename(target,old);
        had=true;
      }catch(error){if(error.code!=='ENOENT')throw error;}
      try{
        // Keep any previously provisioned tool from the other package group.
        if(had)await fs.cp(old,fresh,{recursive:true,force:false,dereference:false,verbatimSymlinks:true});
        await fs.rename(fresh,target);
        for(const name of missing.filter(name=>name!=='uv'))await probeLocalTool(name);
      }catch(error){
        await fs.rm(target,{recursive:true,force:true});
        if(had)await fs.rename(old,target);
        throw error;
      }
    }
    if(missing.includes('uv')){
      const wheel=path.join(stage,'uv.whl');
      await verifiedDownload(uvUrl,wheel,22000000,uvDigest);
      const {stdout}=await runLocalTool('unzip',['-Z1',wheel],{timeout:10000});
      const matches=stdout.split('\n').filter(name=>/^uv-[^/]+\.data\/scripts\/uv$/.test(name));
      assert.equal(matches.length,1,'锁定的 uv 包里应有一个 uv 可执行文件。');
      const {stdout:bytes}=await runLocalTool('unzip',['-p',wheel,matches[0]],{
        encoding:'buffer',maxBuffer:70_000_000,timeout:10000,
      });
      const file=path.join(stage,'uv');
      await fs.writeFile(file,bytes,{mode:0o700});
      await exec(file,['--version'],{timeout:10000});
      const target=path.join(nativeToolsRoot,'bin');
      await fs.mkdir(target,{recursive:true,mode:0o700});
      await fs.rename(file,path.join(target,'uv'));
    }
    return missing;
  }finally{await fs.rm(stage,{recursive:true,force:true});}
}
