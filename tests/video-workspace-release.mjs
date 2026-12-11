import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {parseArgs} from 'node:util';

const {values:args}=parseArgs({options:{candidate:{type:'string'},rollback:{type:'string'},out:{type:'string'},
  'seed-only':{type:'boolean'},'reuse-seed':{type:'boolean'}}});
assert.ok(args.candidate && args.rollback && args.out,'使用 --candidate、--rollback 和新建的 --out 目录。');
assert.ok(!args['seed-only'] || !args['reuse-seed']);
const candidate=path.resolve(args.candidate),rollback=path.resolve(args.rollback),output=path.resolve(args.out);
if(!args['reuse-seed'])await fs.mkdir(output,{mode:0o700});
const legacy=path.join(output,'legacy-original'), legacyCopy=path.join(output,'legacy-rollback-copy');
const isolatedA=path.join(output,'candidate-a'),isolatedB=path.join(output,'candidate-b');
const processes=new Set();
const report={ok:false,checks:{}};

function envFor(dataDir){
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>! /^(MENTORY|MINDALONG|DS[_-]?BOT|DSH)_/i.test(key)));
  return {...env,MENTORY_PORT:'0',MENTORY_PREVIOUS_PORT:'0',MENTORY_DATA_DIR:dataDir,MENTORY_MOCK:'1',MENTORY_OPENMAIC_URL:'',
    XDG_CONFIG_HOME:path.join(output,'xdg-config'),XDG_DATA_HOME:path.join(output,'xdg-data'),XDG_CACHE_HOME:path.join(output,'xdg-cache'),
    DISPLAY:'',WAYLAND_DISPLAY:'',BROWSER:'/bin/false'};
}

async function run(root,argv,dataDir,label,{listen=false}={}){
  const log=await fs.open(path.join(output,label+'.log'),'w');
  let stdout='';
  const child=spawn(argv[0],argv.slice(1),{cwd:root,env:envFor(dataDir),stdio:['ignore','pipe',log.fd]});
  processes.add(child);
  const exit=once(child,'exit').finally(()=>{processes.delete(child);return log.close();});
  child.stdout.on('data',chunk=>{stdout+=chunk;void log.write(chunk).catch(()=>{});});
  if(!listen){
    const [code,signal]=await exit;
    return {code,signal,log:path.join(output,label+'.log')};
  }
  for(let i=0;i<250;i++){
    const origin=stdout.match(/Mentory · (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if(origin){
      const port=Number(new URL(origin).port);
      assert.ok(port>0 && port!==3211 && port!==3210);
      return {origin,finish:async()=>{
        if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');
        assert.equal((await exit)[0],0);
      }};
    }
    if(child.exitCode!==null||child.signalCode!==null)throw Error('启动失败。查看 '+path.join(output,label+'.log'));
    await delay(80);
  }
  throw Error('没有收到系统分配端口。查看 '+path.join(output,label+'.log'));
}

const launch=(root,data,label)=>run(root,[root===rollback?'./mentory':'./scripts/mentory'],data,label,{listen:true});
async function api(app,route,body,options={}){
  const result=await fetch(app.origin+route,{...options,...(body!==undefined&&{method:'POST',headers:{'Content-Type':'application/json',...options.headers},body:JSON.stringify(body)})});
  assert.equal(result.status,options.status??200,route);
  return result.json();
}
async function manifest(root){
  const files={};
  async function visit(sub=''){
    for(const entry of (await fs.readdir(path.join(root,sub),{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))){
      const key=path.join(sub,entry.name),file=path.join(root,key);
      if(entry.isDirectory())await visit(key);
      else if(entry.isSymbolicLink())files[key]={link:await fs.readlink(file)};
      else{
        assert.ok(entry.isFile());
        const bytes=await fs.readFile(file);
        files[key]={bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
      }
    }
  }
  await visit();
  return files;
}

async function seedLegacy(){
  const old=await launch(rollback,legacy,'rollback-old-seed');
  const {course}=await api(old,'/api/courses',{name:'旧版概率与统计'},{status:201});
  const lessons='/api/courses/'+encodeURIComponent(course.id)+'/lessons';
  const created=await api(old,lessons,{title:'旧版保存的课时',goal:'回看条件概率',operationId:randomUUID()},{status:201});
  const legacyWorkspace=(await api(old,'/api/state?summary=1')).workspace.id;
  await old.finish();
  const original=await manifest(legacy);
  await fs.writeFile(path.join(output,'legacy-sha256.json'),JSON.stringify(original,null,2)+'\n');
  const seed={rollback,lessons,lessonId:created.lesson.id,legacyWorkspace};
  await fs.writeFile(path.join(output,'seed.json'),JSON.stringify(seed,null,2)+'\n');
  return seed;
}

async function verify(seed,original){
  const {lessons,lessonId,legacyWorkspace}=seed;
  assert.deepEqual(await manifest(legacy),original);
  const mismatch=await run(candidate,['./scripts/mentory'],legacy,'reject-legacy-launch');
  assert.notEqual(mismatch.code,0);
  assert.match(await fs.readFile(mismatch.log,'utf8'),/旧版学习空间/);
  const wrongInstall=await run(candidate,['./scripts/install.sh','--dry-run','--no-desktop'],legacy,'reject-legacy-install');
  assert.notEqual(wrongInstall.code,0);
  assert.match(await fs.readFile(wrongInstall.log,'utf8'),/旧版学习空间/);
  assert.deepEqual(await manifest(legacy),original);
  report.checks.legacyRejectedWithoutWrites=true;

  const a=await launch(candidate,isolatedA,'candidate-a-first');
  const aBefore=await api(a,'/api/state');
  assert.equal(aBefore.courses.length,0);
  const {course:aCourse}=await api(a,'/api/courses',{name:'独立空间甲'},{status:201});
  await api(a,'/api/courses/'+encodeURIComponent(aCourse.id)+'/lessons',undefined,{status:404});
  const aWorkspace=aBefore.workspace.id;
  await a.finish();
  const b=await launch(candidate,isolatedB,'candidate-b');
  const bBefore=await api(b,'/api/state');
  assert.equal(bBefore.courses.length,0);
  assert.notEqual(bBefore.workspace.id,aWorkspace);
  const wrongWorkspace=await api(b,'/api/courses',{name:'跨空间请求'},
    {status:409,headers:{'x-mentory-workspace':aWorkspace}});
  assert.equal(wrongWorkspace.code,'WORKSPACE_CHANGED');
  await api(b,'/api/courses',{name:'独立空间乙'},{status:201});
  await b.finish();
  const restored=await launch(candidate,isolatedA,'candidate-a-restored');
  const after=await api(restored,'/api/state');
  assert.equal(after.workspace.id,aWorkspace);
  assert.deepEqual(after.courses.map(course=>course.name),['独立空间甲']);
  await restored.finish();
  report.checks.dataDirectorySwitch={first:aWorkspace,second:bBefore.workspace.id,restored:aWorkspace};

  await fs.cp(legacy,legacyCopy,{recursive:true,filter:file=>path.basename(file)!=='.mindalong.lock'});
  const rolledBack=await launch(rollback,legacyCopy,'rollback-reopened-copy');
  assert.equal((await api(rolledBack,'/api/state?summary=1')).workspace.id,legacyWorkspace);
  assert.equal((await api(rolledBack,lessons+'/'+lessonId)).lesson.title,'旧版保存的课时');
  await rolledBack.finish();
  assert.deepEqual(await manifest(legacy),original);
  const saved=JSON.parse(await fs.readFile(path.join(isolatedA,'state.json'),'utf8'));
  assert.ok(saved.videoClassrooms);
  assert.equal(Object.hasOwn(saved,'lessonStage'),false);
  report.checks.rollbackPackageReopenedOldLesson=true;
  report.checks.legacyOriginalUnchanged=true;
}

try{
  const seed=args['reuse-seed']?JSON.parse(await fs.readFile(path.join(output,'seed.json'),'utf8')):await seedLegacy();
  assert.equal(seed.rollback,rollback);
  const original=JSON.parse(await fs.readFile(path.join(output,'legacy-sha256.json'),'utf8'));
  report.checks.legacyWorkspace={id:seed.legacyWorkspace,files:Object.keys(original).length};
  if(!args['seed-only'])await verify(seed,original);
  report.ok=true;
}finally{
  for(const child of processes)child.kill('SIGTERM');
  await fs.writeFile(path.join(output,args['seed-only']?'seed-summary.json':'summary.json'),JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify(report));
}
