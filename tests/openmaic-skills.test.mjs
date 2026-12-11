import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,readdir,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {bootUpstream,upstreamImport} from '../server/runtime/bootstrap.mjs';
import {registerWorkspaceSkills} from '../server/runtime/workspace-discovery.mjs';

test('原生技能发现读取完整的 OpenMAIC 课堂方法并拒绝目录穿越',async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'mentory-native-skills-'));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const host=await bootUpstream({dataDir,home:join(dataDir,'harness'),baseUrl:'http://127.0.0.1:1'},'offline-skill-test');
  t.after(()=>host.close());
  const {FileSystemSkillProvider}=await upstreamImport('@deepseek-ai/dsh-skill-filesystem');
  const agent={ctx:host.ctx};
  const dispose=registerWorkspaceSkills(agent,FileSystemSkillProvider,{dataDir,bundled:true});
  t.after(dispose);
  const opts={cwd:dataDir,signal:new AbortController().signal};
  const native=host.ctx.get('skills');
  const names=(await native.list(opts)).map(item=>item.name);
  const assetRoot=new URL('../server/assets/openmaic-skills/',import.meta.url);
  const packedSkills=['openmaic'];
  for(const category of ['agent-runtime','classroom']){
    for(const row of await readdir(new URL(category+'/',assetRoot),{withFileTypes:true})){
      if(!row.isDirectory())continue;
      const content=await readFile(new URL(category+'/'+row.name+'/SKILL.md',assetRoot),'utf8');
      packedSkills.push(/^name: ([^\r\n]+)$/m.exec(content)[1]);
    }
  }
  assert.deepEqual(packedSkills.filter(name=>!names.includes(name)),[]);
  const skill=await native.get('feynman-learning',opts);
  const original=await readFile(new URL('agent-runtime/feynman-learning/SKILL.md',assetRoot),'utf8');
  assert.equal(skill.content.trim(),original.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/,'').trim());
  assert.match(skill.content,/费曼学习/);
  assert.equal(await native.get('../package.json',opts),undefined);
  assert.equal(await native.get('agent-runtime/../../package.json',opts),undefined);
});
