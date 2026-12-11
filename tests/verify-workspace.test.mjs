import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, mkdtemp, open, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createStore} from '../server/store.mjs';
import {legacyWelcome} from './fixtures/legacy-advisor-welcome.mjs';

async function verify(workspace, profile, extra=[]) {
  const dir=await mkdtemp(path.join(os.tmpdir(),'mentory-gate-report-'));
  const filename=path.join(dir,'report.json');
  try {
    const report=await open(filename,'w');
    let code, signal;
    try {
      const child=spawn(process.execPath,['scripts/verify-workspace.mjs','--workspace',workspace,'--profile',profile,'--json',...extra],
        {stdio:['ignore',report.fd,'inherit']});
      [code,signal]=await once(child,'close');
    } finally {
      await report.close();
    }
    assert.equal(signal,null);
    return {code,report:JSON.parse(await readFile(filename,'utf8'))};
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
}

test('the retired journey profile is rejected at argument validation', () => {
  const result=spawnSync(process.execPath,['scripts/verify-workspace.mjs','--workspace','unused',
    '--profile','journey','--evidence','unused.json'],{encoding:'utf8'});
  assert.equal(result.status,2,result.stdout+result.stderr);
  assert.match(result.stderr,/--profile clean\|demo\s/);
});

test('the workspace gate distinguishes a clean 0-course space from a demo with counts', {timeout:60000}, async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),'mentory-verify-workspace-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const clean=path.join(root,'clean');
  const store=createStore({dataDir:clean});
  await store.init();
  assert.equal((await verify(clean,'clean')).code,0);

  await store.createCourse({name:'生成课程 · demo'});
  const bad=await verify(clean,'clean');
  assert.equal(bad.code,1);
  assert.equal(bad.report.ok,false);

  const demo=await verify(clean,'demo',['--expected-counts','0']);
  assert.equal(demo.code,0,demo.report.findings.map(x=>x.detail).join('、'));
  assert.equal(demo.report.ok,true);
});

test('clean rejects individual persisted residues and only allows configured model state by request', async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),'mentory-zero-gate-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const store=createStore({dataDir:root});
  await store.init();
  const snapshot=store.getSnapshot();
  const filename=path.join(root,'state.json');
  const privateText='sk\x2dprivate-marker-never-in-report';
  const item={id:privateText};
  const page=state=>state.boards.advisor.pages[0];
  const initial=await readFile(filename,'utf8');
  const accepted=await verify(root,'clean');
  assert.equal(accepted.code,0);
  assert.equal(accepted.report.workspaceId,snapshot.workspaceId);
  assert.equal(await readFile(filename,'utf8'),initial);

  const cases = [
    ['归档课程','课程为空',state=>state.courses=[{archived:true}]],
    ['资料','资料为空',state=>state.courses=[{materials:[item]}]],
    ['资料历史','资料为空',state=>state.courses=[{materialHistory:[item]}]],
    ['归档目录历史','资料为空',state=>state.courses=[{collectionHistory:[item]}]],
    ['资料回收站','资料为空',state=>state.materialTrash={advisor:[item]}],
    ['班主任文件','班主任文件为空',state=>state.advisorFiles=[item]],
    ['导入批次','无导入批次',state=>state.materialImportBatches={one:item}],
    ['旧欢迎','持久消息为空',state=>state.messages.advisor=[legacyWelcome()]],
    ['其他联系人消息','持久消息为空',state=>state.messages.orphan=[item]],
    ['已完成轮次','轮次为空',state=>state.runs={one:{...item,status:'complete'}}],
    ['会话','会话为空',state=>state.sessions.advisor=[item]],
    ['会话指针','会话为空',state=>state.teachers[0].upstreamSessionId=privateText],
    ['首次状态','尚未开始首次对话',state=>state.teachers[0].onboarding={status:'in_progress'}],
    ['其他老师','只有班主任',state=>state.teachers.push({role:'tutor'})],
    ['群','群为空',state=>state.groups=[item]],
    ['安排','学习安排为空',state=>state.plan.items=[item]],
    ['旧安排','学习安排为空',state=>state.plan.notes=privateText],
    ['学习记录','学习记录为空',state=>state.learningRecords.orphan=[item]],
    ['权限','权限',state=>state.config.agentAccess=privateText],
    ['状态结构','state.json',state=>delete state.messages],
    ...['blocks','ink','notes','widgets','submissions','problem','question','text'].map(key=>
      [key,'黑板为空',state=>page(state)[key]=[item]]),
    ['课时板书','黑板为空',state=>state.lessonBoards={one:{board:{pages:[{notes:[item]}]}}}],
    ...['lessons','stages','versions','attempts','jobs','batches','work'].map(key=>
      [key,'课时及作答为空',state=>state.lessonStage={[key]:{one:item}}]),
    ...['rooms','jobs','work'].map(key=>
      ['视频 '+key,'独立视频为空',state=>state.videoClassrooms={[key]:{one:item}}]),
  ];
  async function rejects(label, extra) {
    const checked=await verify(root,'clean',extra);
    assert.equal(checked.code,1);
    assert.equal(checked.report.ok,false);
    assert.ok(checked.report.findings.some(finding=>
      finding.label.replace(/^clean /,'')===label && !finding.ok),label);
    assert.ok(!JSON.stringify(checked.report).includes(privateText));
  }
  for (const [name,label,inject] of cases) await t.test(name,async()=>{
    const fixture=structuredClone(snapshot);
    inject(fixture);
    await writeFile(filename,JSON.stringify(fixture));
    await rejects(label);
  });
  await writeFile(filename,initial);
  const diskCases=[
    ['headteacher/originals','无受管资料文件'],
    ['headteacher/extracted','无受管资料文件'],
    ['.classroom-work/job','无受管资料文件'],
    ['submissions','无持久提交文件'],
    ['harness/sessions','无原生会话文件'],
    ['plan-archive','无旧学习安排文件'],
  ];
  for (const [directory,label] of diskCases) await t.test(directory,async()=>{
    const parent=path.join(root,directory);
    const residue=path.join(parent,privateText);
    await mkdir(parent,{recursive:true});
    await writeFile(residue,privateText);
    try { await rejects(label); }
    finally { await rm(residue); }
  });
  const link=path.join(root,'headteacher','originals','orphan');
  await symlink('/does-not-exist',link);
  await rejects('无受管资料文件');
  await rm(link);

  await mkdir(path.join(root,'.model-keys'));
  await rejects('无个人模型密钥');
  assert.equal((await verify(root,'clean',['--allow-configured'])).code,0);
  await rm(path.join(root,'.model-keys'),{recursive:true});
  snapshot.config.modelConnections=[{secretRef:privateText}];
  await writeFile(filename,JSON.stringify(snapshot));
  await rejects('无保存的模型连接');
  assert.equal((await verify(root,'clean',['--allow-configured'])).code,0);
  snapshot.messages.advisor=[legacyWelcome()];
  await writeFile(filename,JSON.stringify(snapshot));
  await rejects('持久消息为空',['--allow-configured']);
  snapshot.messages.advisor=[];
  for (const mode of ['danger-full-access','workspace-write']) {
    snapshot.config.agentAccess=mode;
    await writeFile(filename,JSON.stringify(snapshot));
    const checked=await verify(root,'clean',['--allow-configured']);
    assert.equal(checked.code,0,mode);
    assert.ok(checked.report.findings.some(finding=>finding.label==='clean 权限' && finding.ok),mode);
  }
  // A valid course-only setting is a customized profile, outside the clean template.
  snapshot.config.agentAccess='course-only';
  await writeFile(filename,JSON.stringify(snapshot));
  await rejects('权限',['--allow-configured']);
});
