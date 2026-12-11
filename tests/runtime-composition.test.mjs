import {bootUpstream} from '../server/runtime/bootstrap.mjs';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('mounted DSH composition enables isolated native instruction and skill discovery', async t => {
  const home = await mkdtemp(path.join(tmpdir(),'mentory-runtime-composition-'));
  const profile=path.join(home,'profiles','mentory');
  await mkdir(profile,{recursive:true});
  await writeFile(path.join(profile,'cordis.patch.yml'),'- id: webserver\n  disabled: true\n- id: web-runtime\n  disabled: true\n');
  const host = await bootUpstream({home},'offline-composition-fixture');
  t.after(async () => {
    try { await host.close(); }
    finally { await rm(home,{recursive:true,force:true}); }
  });
  const workDir=path.join(home,'bot','workspace');
  const bot = await host.bots.createBot({name:'运行组成夹具',workDir});
  const agent = await host.bots.resolveAgent(host.bots.chatOf(bot.id));
  const compositions = host.ctx.agentPresets.inspectCompositions(agent.ctx);
  assert.ok(compositions.length > 0);
  assert.ok(compositions.some(composition => composition.modules.some(row => row.moduleName === '@deepseek-ai/dsh-persona')));
  const modules=compositions.flatMap(composition=>composition.modules.map(row=>row.moduleName));
  assert.equal(modules.filter(name=>name==='@deepseek-ai/dsh-agent-instructions').length,1);
  assert.ok(modules.some(name=>name.endsWith('/workspace-discovery.mjs')));
  assert.ok(modules.includes('@deepseek-ai/dsh-skill-filesystem'));
  assert.ok(compositions.every(composition=>composition.leakedServices.length===0));
  assert.equal(agent.ctx.get('workingDirectory').get(agent.session),workDir);
  const fs=agent.ctx.get('fs');
  const target=await fs.resolve(workDir);
  assert.equal((await fs.stat(target)).type,'directory');
});
