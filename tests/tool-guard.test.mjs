import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {installMaterialProtection} from '../server/runtime/course-file-policy.mjs';

async function fixture(t) {
  const temporary=await mkdtemp(join(tmpdir(),'mentory-owned-docs-'));
  t.after(()=>rm(temporary,{recursive:true,force:true}));
  const root=await realpath(temporary);
  const course=join(root,'courses','course');
  const ordinary=join(course,'examples');
  await mkdir(ordinary,{recursive:true});
  const owned=join(course,'AGENTS.md');
  await writeFile(owned,'学生授权的真实约定');
  const ownership=()=>['courses/course/AGENTS.md','courses/course/LEARNING.md'];
  const dispatched=[];
  const fs={processPath:target=>target,writeText:writeFile,readText:filename=>readFile(filename,'utf8'),
    editText:filename=>dispatched.push(filename),patchText:filename=>dispatched.push(filename),
    deleteFile:filename=>dispatched.push(filename),moveFile:filename=>dispatched.push(filename)};
  const sandbox={confine:async argv=>({argv:['/usr/bin/bwrap','--bind',root,root,'--',...argv]})};
  const shell={execute:async spec=>sandbox.confine(spec.argv,spec.sandboxPolicy,spec.signal)};
  installMaterialProtection({fs,sandbox,shell},root,ownership);
  return {root,course,ordinary,owned,fs,shell,dispatched};
}

test('文件写入检查宿主实际拥有的路径及其别名',async t=>{
  const {ordinary,owned,fs,dispatched}=await fixture(t);
  const alias=join(ordinary,'alias.md');
  await symlink(owned,alias);
  for (const name of ['writeText','editText','patchText','deleteFile']) {
    assert.throws(()=>fs[name](owned,'被拒绝'),/由 Mentory 管理/);
    assert.throws(()=>fs[name](alias,'被拒绝'),/由 Mentory 管理/);
  }
  assert.throws(()=>fs.moveFile(join(ordinary,'AGENTS.md'),owned),/由 Mentory 管理/);
  assert.deepEqual(dispatched,[]);
  assert.equal(await fs.readText(owned),'学生授权的真实约定');
});

test('同名普通文件和课程索引用原生工具读写',async t=>{
  const {ordinary,course,fs}=await fixture(t);
  for(const file of ['AGENTS.md','INDEX.md','LEARNING.md','identity.md'].map(name=>join(ordinary,name)).concat(join(course,'INDEX.md'))){
    await fs.writeText(file,'普通 Markdown');
    assert.equal(await fs.readText(file),'普通 Markdown');
  }
});

test('命令按实际文件挂载保护范围，允许读和同名文件',async t=>{
  const {root,course,owned,ordinary,shell}=await fixture(t);
  const argv=['bash','-lc','cat AGENTS.md && printf text > examples/AGENTS.md'];
  const command=await shell.execute({argv,sandboxPolicy:{mode:'workspace-write',workspaceRoot:root}});
  const readOnly=command.argv.flatMap((token,index)=>token==='--ro-bind'?[command.argv[index+1]]:[]);
  assert.ok(readOnly.includes(owned));
  assert.ok(!readOnly.includes(join(ordinary,'AGENTS.md')));
  assert.ok(!readOnly.includes(join(course,'INDEX.md')));
  assert.deepEqual(command.argv.slice(-argv.length),argv);
});
