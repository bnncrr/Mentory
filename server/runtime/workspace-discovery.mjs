import {realpathSync} from 'node:fs';
import {readFile, realpath} from 'node:fs/promises';
import {AsyncLocalStorage} from 'node:async_hooks';
import {basename, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

export function inDirectory(root, path) {
  const subpath=relative(root,path);
  return !isAbsolute(subpath) && subpath!=='..' && !subpath.startsWith('..'+sep);
}

function workspacePathCheck(dataDir, admitted) {
  const root=resolve(dataDir);
  const canonicalRoot=realpathSync(root);
  return async path=>{
    const input=resolve(path);
    const requested=inDirectory(canonicalRoot,input) ? resolve(root,relative(canonicalRoot,input)) : input;
    const expected=inDirectory(root,requested) ? resolve(canonicalRoot,relative(root,requested)) : requested;
    if(!admitted(requested) || await realpath(requested)!==expected) {
      throw Object.assign(Error('文件不在本轮允许发现的目录中。'),{code:'ENOENT'});
    }
    return expected;
  };
}

export async function readWorkspaceText(dataDir, filename) {
  const check=workspacePathCheck(dataDir,path=>path===resolve(filename));
  return readFile(await check(filename),'utf8');
}

function scopedFilesystem(fs,dataDir,admitted) {
  const check=workspacePathCheck(dataDir,admitted);
  return {
    async resolve(path,options) {
      return fs.resolve(await check(path),options);
    },
    async stat(target,signal){
      await check(target.displayPath);
      return fs.stat(target,signal);
    },
    async *streamText(target,signal) {
      await check(target.displayPath);
      yield*await fs.streamText(target,signal);
    },
    async readText(target,signal) {
      await check(target.displayPath);
      return fs.readText(target,signal);
    },
    async listDir(target) {
      await check(target.displayPath);
      const entries=await fs.listDir(target);
      const included=await Promise.all(entries.map(entry=>check(entry.target.displayPath).then(()=>true,()=>false)));
      return entries.filter((_,index)=>included[index]);
    },
    processPath:target=>fs.processPath(target),
  };
}

export const name = 'mentory-instruction-filesystem';
export const instructionRootMarker = '.mentory-instruction-root';
const instructionScope = new AsyncLocalStorage();

export function workspaceInstructionScope({dataDir,courseDir,instructionDir,advisor}) {
  const root=resolve(dataDir);
  const directories=advisor ? [instructionDir,courseDir] : [courseDir,instructionDir];
  const files=new Map([[join(root,'AGENTS.md'),join(root,'AGENTS.md')]]);
  let cwd=root;
  for(const directory of new Set(directories.filter(Boolean).map(dir=>resolve(dir)))) {
    const filename=join(directory,'AGENTS.md');
    if(files.has(filename) && directory===cwd)continue;
    // A selected course can sit beside the advisor. Present their allowed
    // files in precedence order to DSH.
    cwd=inDirectory(cwd,directory) ? directory : join(cwd,basename(directory));
    files.set(join(cwd,'AGENTS.md'),filename);
  }
  return {cwd,marker:join(root,instructionRootMarker),files,
    check:workspacePathCheck(root,path=>[...files.values()].includes(path)),
    reportedFiles:new Map([...files].map(([alias,path])=>[relative(root,alias),relative(root,path)]))};
}

export function withWorkspaceInstructionScope(scope,signal,next) {
  return instructionScope.run({scope,signal},next);
}

function scopeForSignal(signal) {
  const active=instructionScope.getStore();
  return active?.signal===signal ? active?.scope : undefined;
}

// These isolated Cordis services are visible only to the native discovery row.
// The plugin's deferred file-touch probes have a different signal and see an
// empty filesystem. Every actual model step discovers its current baseline.
export function apply(ctx) {
  ctx.provide('workingDirectory',{
    async ensure(_agent,signal) { return scopeForSignal(signal)?.cwd ?? sep; },
  });
  ctx.provide('fs',{
    async resolve(path,{signal}={}) {
      signal?.throwIfAborted();
      const scope=scopeForSignal(signal);
      if(path===scope?.marker)return {marker:true};
      const filename=scope?.files.get(path);
      if(!filename)return {};
      const fs=ctx.root.get('fs');
      const canonical=await scope.check(filename).catch(error=>{
        if(['ENOENT','ENOTDIR'].includes(error.code))return undefined;
        throw error;
      });
      if(!canonical)return {};
      const target=await fs.resolve(canonical,{signal});
      return fs.processPath(target)===canonical ? {filename,target} : {};
    },
    async stat({marker,target},signal) {
      signal?.throwIfAborted();
      if(marker)return {type:'directory'};
      if(target)return ctx.root.get('fs').stat(target,signal);
    },
    async *streamText({filename,target},signal) {
      await scopeForSignal(signal).check(filename);
      yield*await ctx.root.get('fs').streamText(target,signal);
    },
  });
}

const bundledSkillRoot=fileURLToPath(new URL('../assets/openmaic-skills/',import.meta.url));

export function registerWorkspaceSkills(agent,FileSystemSkillProvider,{dataDir,courseDir,instructionDir,bundled}) {
  const workspaceRoots=[...new Set([courseDir,instructionDir].filter(Boolean).map(dir=>join(resolve(dir),'skills')))];
  const roots=[...workspaceRoots,...(bundled?[bundledSkillRoot,...['agent-runtime','classroom'].map(dir=>join(bundledSkillRoot,dir))]:[])];
  const fs=scopedFilesystem(agent.ctx.get('fs'),dataDir,path=>roots.some(root=>inDirectory(root,path)));
  return agent.ctx.get('skills').registerProvider(control=>new FileSystemSkillProvider({
    logger:agent.ctx.logger,
    get:name=>name==='fs' ? fs : agent.ctx.get(name),
  },control,{includeDefaultRoots:false,customSkillDirs:roots,watch:false,providerName:'mentory-workspace'}));
}

export function nativeSearchRestriction({path},cwd,dataDir,courseDir) {
  const blocked='请指定当前工作目录里的文件或目录。私有运行记录不能从课程材料搜索打开。';
  if(!cwd)return blocked;
  const requested=resolve(cwd,path||'.');
  let target,root;
  try {
    target=realpathSync(requested);
    root=realpathSync(dataDir);
  } catch { return blocked; }
  // Avoid sweeping the managed workspace from a parent directory. Preserve
  // explicitly requested searches of other local user directories.
  if(inDirectory(target,root))return blocked;
  if(!inDirectory(root,target) && !inDirectory(root,requested))return;
  if(target!==requested)return blocked;
  const first=relative(cwd,target).split(sep)[0];
  if(inDirectory(cwd,target) && first && !['teachers','boards','skills','.agents','.dsh'].includes(first))return;
  const managed=courseDir && resolve(root,relative(resolve(dataDir),resolve(courseDir)));
  if(managed && ['originals','extracted'].some(dir=>
    inDirectory(join(managed,dir),requested) && inDirectory(join(managed,dir),target)))return;
  return blocked;
}
