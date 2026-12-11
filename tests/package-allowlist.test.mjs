import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {mkdtemp, open, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {assertGenericRuntime} from './fixtures/harness-scan.mjs';
async function run(root,command,args) {
  const file=path.join(root,'stdout');
  const handle=await open(file,'w');
  try {
    const child=spawn(command,args,{stdio:['ignore',handle.fd,'inherit']});
    const [code]=await once(child,'exit');
    assert.equal(code,0);
  }finally{await handle.close();}
  return {stdout:await readFile(file,'utf8')};
}

test('the student package is closed over the current server imports and is reproducible', {timeout:120000}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'mentory-package-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const build = async out => {
    const {stdout} = await run(root,process.execPath, ['scripts/package-student.mjs', '--out', out]);
    const file = stdout.trim();
    assert.equal(file.split('\n').length,1);
    assert.ok(file.endsWith('.tar.gz'), stdout);
    return {file, sha:createHash('sha256').update(await readFile(file)).digest('hex')};
  };
  const first = await build(path.join(root,'a'));
  const second = await build(path.join(root,'b'));
  assert.equal(first.sha, second.sha);
  const {stdout:listing} = await run(root,'tar', ['-tzf', first.file]);
  assert.match(listing, /Mentory\/server\/error-copy\.mjs/);
  assert.match(listing, /Mentory\/server\/mock-runtime\.mjs/);
  assert.doesNotMatch(listing, /Mentory\/(?:docs\/examples|tests)\/|math-check\.mjs|rendering-fixture/);
  assert.doesNotMatch(listing, /Mentory\/server\/runtime\/lesson-(?:review|scope|attribution)\.mjs/);
  for(const active of ['native-cards','native-ownership','teacher-models'])assert.ok(listing.includes('Mentory/server/runtime/'+active+'.mjs'));
  await run(root,'tar',['-xzf',first.file,'-C',root]);
  await assertGenericRuntime(path.join(root,'Mentory'),['server','public','.runtime/openmaic']);
  for (const file of ['public/brand/mentory-logo.png', 'public/brand/mentory-icon.png']) assert.match(listing, new RegExp('Mentory/' + file.replaceAll('/','\\/')));
  for (const file of ['LICENSE', 'scripts/install.sh', 'scripts/mentory', 'scripts/install.mjs', 'scripts/install-models.mjs', 'scripts/launch.mjs']) assert.match(listing, new RegExp('Mentory/' + file.replaceAll('/','\\/')));
  const {stdout:verbose} = await run(root,'tar', ['-tvzf', first.file]);
  assert.match(verbose, /-rwxr-xr-x .*Mentory\/scripts\/install\.sh/);
  assert.match(verbose, /-rwxr-xr-x .*Mentory\/scripts\/mentory/);
  const {stdout:readme} = await run(root,'tar', ['-xOf', first.file, 'Mentory/README.md']);
  assert.deepEqual(
    listing.split('\n').filter(file => path.dirname(file) === 'Mentory/docs' && !file.endsWith('/')).sort(),
    ['Mentory/docs/AI-INSTALL.md', 'Mentory/docs/DATA_AND_RECOVERY.md', 'Mentory/docs/THIRD_PARTY_NOTICES.md', 'Mentory/docs/UPSTREAM.lock.json', 'Mentory/docs/USER_GUIDE.md'],
  );
  const manuals = await Promise.all(['USER_GUIDE.md','DATA_AND_RECOVERY.md'].map(name=>
    readFile(path.join(root,'Mentory','docs',name),'utf8')));
  assert.ok(manuals[0].includes('### 安装与模型连接'));
  assert.ok(manuals[1].includes('scripts/workspace-data.mjs restore'));
  assert.ok(manuals.every(manual=>!manual.includes('## 源码仓库指引')));
  const tutorMarkdown = listing.split('\n').filter(file=>file.startsWith('Mentory/server/templates/tutor/') && file.endsWith('.md'));
  assert.deepEqual(tutorMarkdown.map(file=>path.basename(file)).sort(),['AGENTS.teacher.md','identity.md','onboarding.md','teaching.md']);
  for (const [, filename] of readme.matchAll(/\]\((docs\/[^#)]+)/g)) {
    assert.ok(listing.split('\n').includes('Mentory/' + filename), filename);
  }
  assert.match(readme, /\.\/scripts\/install\.sh/);
  assert.match(readme, /\.\/scripts\/mentory/);
  assert.doesNotMatch(readme, /\.\/scripts\/setup\.sh/);
});
