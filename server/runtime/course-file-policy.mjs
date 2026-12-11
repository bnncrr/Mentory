import {lstatSync, realpathSync} from 'node:fs';
import {isAbsolute, join, relative, resolve, sep} from 'node:path';
import {inDirectory} from './workspace-discovery.mjs';

const denied = '仅课程目录可读写：请使用本老师工作目录里的实际路径。越界路径和符号链接已拒绝。';
const filePaths = new Set(['read', 'read_image', 'write', 'edit']);
const searchPaths = new Set(['glob', 'grep']);
export const courseFileTools = new Set([...filePaths, ...searchPaths, 'bash', 'present', 'deliver_file']);

function checkPath(root, filename) {
  if (typeof filename !== 'string' || !filename.trim() || filename.includes('\0') || /^~(?:[\\/]|$)/u.test(filename) ||
      filename.split(/[\\/]/u).includes('..')) throw Error(denied);
  const target = resolve(root, filename);
  if (!inDirectory(root, target)) throw Error(denied);
  let current = root;
  for (const part of relative(root, target).split(sep).filter(Boolean)) {
    current = join(current, part);
    const info = lstatSync(current, {throwIfNoEntry:false});
    if (!info) break; // Native writes can create a new path under a checked ancestor.
    if (info.isSymbolicLink()) throw Error(denied);
  }
}

export function courseFileViolation(root, name, args, readOnlyFiles) {
  if (args.sandbox_permissions !== undefined) return '仅课程目录可读写：当前档位不允许扩大本轮工具权限。';
  if (name === 'bash' && args.run_in_background) return '仅课程目录可读写：请在当前回复中运行命令。';
  try {
    if (!root || !isAbsolute(root) || realpathSync(root) !== root || !lstatSync(root).isDirectory()) return denied;
    if (filePaths.has(name) && !(['read','read_image'].includes(name) && readOnlyFiles?.includes(args.file_path)))
      checkPath(root, args.file_path);
    if (searchPaths.has(name)) checkPath(root, args.path ?? '.');
    if (name === 'deliver_file') checkPath(root, args.path);
    if (name === 'present') for (const file of args.files) checkPath(root, file.path);
    if (name === 'bash') checkPath(root, args.workdir ?? '.');
  } catch {
    return denied;
  }
}

const systemRuntime = ['/usr/bin','/usr/lib','/usr/lib64','/usr/share/fonts','/usr/share/matplotlib',
  '/etc/alternatives','/etc/ld.so.cache','/etc/fonts'];

const managedMessage='这个位置由 Mentory 管理，可以读取。修改约定或学习记录请用对应工具，整理资料请使用课程目录中可写的位置。';

function ownedPaths(directory,documents){
  const owned=new Set(documents());
  const classrooms=new Set([...owned].filter(file=>file.endsWith('/LEARNING.md')).map(file=>file.split(sep)[0]));
  classrooms.add('headteacher');
  return [join(directory,'state.json'),
    ...[...classrooms].flatMap(name=>['originals','source-collections'].map(dir=>join(directory,name,dir))),
    ...[...owned].map(file=>join(directory,file))];
}

function canonicalTarget(filename){
  const existing=lstatSync(filename,{throwIfNoEntry:false});
  if(existing)return realpathSync(filename);
  const parent=resolve(filename,'..');
  return parent===filename?filename:join(canonicalTarget(parent),relative(parent,filename));
}

export function installMaterialProtection(ctx,dataDir,documents=()=>[]){
  if(!dataDir)return;
  const workspace=realpathSync(dataDir);
  const fs=ctx.fs;
  for(const method of ['writeText','editText','patchText','deleteFile','moveFile']){
    const original=fs?.[method];
    if(typeof original!=='function')continue;
    fs[method]=function(...args){
      const targets=method==='moveFile'?args.slice(0,2):args.slice(0,1);
      for(const target of targets){
        const filename=canonicalTarget(this.processPath(target));
        if(ownedPaths(workspace,documents).some(root=>inDirectory(root,filename)||inDirectory(filename,root)))
          throw Error(managedMessage);
      }
      return original.apply(this,args);
    };
  }
  const shell=ctx.shell;
  if(!shell?.execute)return;
  const execute=shell.execute.bind(shell);
  shell.execute=spec=>{
    // SandboxBashExecutor bypasses its confiner for this mode. Preserve ordinary
    // full access via a writable root mount, but still mount product data readonly.
    const policy=spec.sandboxPolicy;
    const full=policy?.mode==='danger-full-access';
    return execute({...spec,onExpiry:'none',
      sandboxPolicy:{...policy,mode:full?'workspace-write':policy?.mode,mentoryFull:full,mentoryMaterialProtection:true}});
  };
  const confine=ctx.sandbox.confine.bind(ctx.sandbox);
  ctx.sandbox.confine=async(argv,policy,signal)=>{
    if(!policy.mentoryMaterialProtection)return confine(argv,policy,signal);
    if(process.platform!=='linux')throw Error('当前系统不能保护资料原件和学习记录，已停止这次本机命令。');
    const full=policy.mentoryFull;
    const confined=full?{
      argv:['/usr/bin/bwrap','--unshare-user','--disable-userns','--unshare-pid','--die-with-parent',
        '--bind','/','/','--proc','/proc','--',...argv],
      enforcement:'full',denialSignatures:['Read-only file system','Permission denied','Device or resource busy'],
      runnerFailureRules:[{fatalSignatures:['bwrap:']}],
    }:await confine(argv,policy,signal);
    const boundary=confined.argv.indexOf('--');
    if(!confined.argv[0]?.endsWith('bwrap') || boundary<0)
      throw Error('无法建立资料原件和学习记录的只读挂载，已停止这次本机命令。');
    const visible=root=>!policy.courseOnly || inDirectory(policy.workspaceRoot,root);
    const targets=ownedPaths(workspace,documents).filter(root=>visible(root)&&lstatSync(root,{throwIfNoEntry:false}));
    const anchors=new Set();
    for(const target of targets){
      if(realpathSync(target)!==target)throw Error(managedMessage);
      for(let p=resolve(target,'..');inDirectory(workspace,p)&&visible(p);p=resolve(p,'..'))anchors.add(p);
    }
    const writable=[policy.workspaceRoot,...(policy.additionalWritableRoots??[])].filter(Boolean);
    const binds=policy.mode==='read-only'?[]:[...anchors].sort((a,b)=>a.length-b.length)
      .filter(p=>full || writable.some(root=>inDirectory(root,p))).flatMap(p=>['--bind',p,p]);
    const readonly=targets.flatMap(target=>['--ro-bind',target,target]);
    return {...confined,argv:[...confined.argv.slice(0,boundary),...binds,...readonly,...confined.argv.slice(boundary)]};
  };
}

// The stock Linux DSH profile binds the host root read-only. The course-only
// policy gives the native executor a separate mount namespace with no host root.
export function confineCourseCommand(argv, {workspaceRoot:root, mode, readOnlyFiles=[]}, SandboxUnavailableError) {
  if (process.platform !== 'linux' || !root || root === '/' ||
      [...systemRuntime,'/bin','/lib','/lib64','/dev','/proc','/sys'].some(dir=>inDirectory(dir,root)||inDirectory(root,dir))) {
    throw new SandboxUnavailableError('workspace-write','仅课程目录可读写：无法为此系统或工作目录建立命令隔离。');
  }
  return {
    argv:['/usr/bin/bwrap','--unshare-all','--unshare-user','--disable-userns','--die-with-parent','--new-session',
      '--clearenv','--setenv','PATH','/usr/bin:/bin','--setenv','HOME',root,'--setenv','TMPDIR',root,
      '--setenv','LANG','C.UTF-8',
      ...systemRuntime.flatMap(dir=>['--ro-bind-try',dir,dir]),
      '--symlink','usr/bin','/bin','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
      '--dev','/dev',mode === 'read-only' ? '--ro-bind' : '--bind',root,root,
      ...readOnlyFiles.flatMap(filename=>['--ro-bind',filename,filename]),'--remount-ro','/','--',...argv],
    enforcement:'full',
    denialSignatures:['Permission denied','Read-only file system','Operation not permitted'],
    runnerFailureRules:[{fatalSignatures:['bwrap:']}],
  };
}
