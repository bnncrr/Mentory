import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {ROOT} from '../server/config.mjs';

const exec=promisify(execFile);
const dependencySections=['dependencies','devDependencies','optionalDependencies','peerDependencies'];
function equalMap(a={},b={}) {
  const keys=Object.keys(a);
  return keys.length===Object.keys(b).length && keys.every(key=>Object.hasOwn(b,key)&&a[key]===b[key]);
}

export async function packageLock(directory) {
  const manifestFile=path.join(directory,'package.json');
  const lockFile=path.join(directory,'package-lock.json');
  const manifest=JSON.parse(await fs.readFile(manifestFile,'utf8'));
  const bytes=await fs.readFile(lockFile);
  const lock=JSON.parse(bytes);
  const root=lock.packages?.[''];
  if(lock.lockfileVersion!==3||!root||root.name!==manifest.name||
      dependencySections.some(key=>!equalMap(manifest[key],root[key])))
    throw Error('依赖声明与锁文件不一致：'+path.basename(directory));
  for(const [name,spec] of Object.entries(lock.packages)){
    if(!name)continue;
    if(!/^node_modules\//.test(name)||name.split('/').includes('..')||spec.link||
      typeof spec.version!=='string'||!/^sha(256|384|512)-[A-Za-z0-9+/=]+$/.test(spec.integrity??''))
      throw Error('依赖锁定条目无效：'+path.basename(directory)+' '+name);
  }
  return {manifest,locks:lock.packages,sha256:createHash('sha256').update(bytes).digest('hex')};
}

export async function verifyPackages(directory,expected) {
  const {locks}=expected??await packageLock(directory);
  const failures=await Promise.all(Object.entries(locks).filter(([name])=>name).map(async ([name,spec])=>{
    const allowed=(values,value)=>!values?.length||(!values.includes('!'+value)&&
      (!values.some(item=>!item.startsWith('!'))||values.includes(value)));
    if(!allowed(spec.os,process.platform)||!allowed(spec.cpu,process.arch))return null;
    const installed=await fs.readFile(path.join(directory,name,'package.json'),'utf8').then(JSON.parse).catch(()=>null);
    if(!installed&&spec.optional)return null;
    return installed?.version===spec.version?null:name;
  }));
  const invalid=failures.filter(Boolean);
  if(invalid.length)throw Error('锁定的依赖缺失或版本不同：'+invalid.slice(0,5).join('、'));
  return Object.keys(locks).length-1;
}

export async function verifyChromium(root=ROOT) {
  const tools=path.resolve(root,'.tools');
  try{
    await exec(process.execPath,['--input-type=module','-e',`
      import {createRequire} from 'node:module';
      const {chromium}=createRequire(process.argv[1])('playwright');
      const browser=await chromium.launch({headless:true,timeout:20000});
      await browser.close();
    `,path.join(tools,'package.json')],{
      env:{...process.env,PLAYWRIGHT_BROWSERS_PATH:path.join(tools,'browsers')},
      timeout:25000,
    });
    return '已启动锁定版本的 Chromium';
  }catch(error){
    const lines=(error.stderr||error.message).split('\n');
    const headline=lines.find(line=>line.startsWith('browserType.launch:'))??lines[0];
    if(headline.includes("Executable doesn't exist at"))
      throw Object.assign(Error(headline,{cause:error}),{code:'CHROMIUM_PAYLOAD_MISSING'});
    const diagnostic=lines.find(line=>
      /FATAL:|error while loading shared libraries|Host system is missing dependencies/.test(line));
    throw Error([headline,diagnostic?.trim()].filter(Boolean).join('\n'),{cause:error});
  }
}

export async function verifyOffice(root=ROOT,environment) {
  const directory=path.resolve(root,'.runtime','office');
  const venv=path.resolve(environment??path.join(directory,'.venv'));
  if(!((await fs.lstat(venv)).isDirectory()))throw Error('Office 环境必须是项目内的目录。');
  const python=path.join(venv,'bin/python');
  await exec(python,['-I','-B','-c',`
import importlib.metadata as metadata
import json
from pathlib import Path
import sys
import sysconfig

environment = Path(sys.argv[1])
prefix = Path(sys.prefix)
assert sys.version_info[:2] == (3, 12) and prefix.resolve() == environment.resolve()
packages = Path(sysconfig.get_path("purelib"))
assert packages.resolve().is_relative_to(prefix.resolve()) and packages.is_dir()
requirements = dict(line.strip().split("==", 1) for line in Path("requirements.txt").read_text().splitlines() if line.strip())
for name, version in requirements.items():
    distribution = metadata.distribution(name)
    assert distribution.version == version, name
    assert distribution.locate_file("").resolve() == packages.resolve(), name
receipt = json.loads((prefix / "mentory-office.json").read_text())
assert receipt == {
    "python": Path(sys.executable).relative_to(prefix).as_posix(),
    "pythonPackages": packages.relative_to(prefix).as_posix(),
    "pythonDistributions": requirements,
}, "Office 依赖回执与实际环境不一致"
import docx, pptx, openpyxl, PIL, pandas, xlsxwriter
`,venv],{cwd:directory,timeout:20000});
  return 'Python 3.12 和 Office 依赖可导入';
}
