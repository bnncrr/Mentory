import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createStore} from '../server/store.mjs';
import {BOOTSTRAP_MARKER} from '../server/workspace-state.mjs';

test('a missing state file is rejected when the workspace already contains data, without overwriting it', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mentory-state-guard-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const dataDir = path.join(root,'space');
  const first = createStore({dataDir});
  await first.init();
  await mkdir(path.join(dataDir,'headteacher'),{recursive:true});
  await writeFile(path.join(dataDir,'headteacher','identity.md'),'手写身份');
  await rm(path.join(dataDir,'state.json'));
  const store = createStore({dataDir});
  await assert.rejects(store.init(), error => error.code === 'WORKSPACE_STATE_MISSING');
  await assert.rejects(stat(path.join(dataDir,'state.json')), {code:'ENOENT'});
  assert.equal(await readFile(path.join(dataDir,'headteacher','identity.md'),'utf8'),'手写身份');
});

test('取消发生在提交前时保留原状态、清理暂存文件并继续下一笔写入', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mentory-state-cancel-'));
  t.after(() => rm(dataDir,{recursive:true,force:true}));
  const store = await createStore({dataDir}).init();
  const before = await readFile(store.stateFile);
  const files = await readdir(dataDir);
  const controller = new AbortController();
  const cancelled = store.mutate(draft => {
    draft.runs.cancelled = {id:'cancelled',teacherId:'advisor',status:'queued'};
  }, undefined, {signal:controller.signal, beforeCommit:()=>controller.abort()});
  const next = store.mutate(async draft => {
    assert.equal(draft.runs.cancelled, undefined);
    assert.deepEqual(await readFile(store.stateFile), before);
    assert.deepEqual((await readdir(dataDir)).sort(), files.sort());
    draft.runs.next = {id:'next',teacherId:'advisor',status:'complete'};
  });
  await Promise.all([assert.rejects(cancelled,{name:'AbortError'}),next]);
  const restored = await createStore({dataDir}).init();
  assert.equal(restored.getRun('cancelled'), null);
  assert.equal(restored.getRun('next').status, 'complete');
});

test('an empty workspace still initializes, and a bootstrap marker lets a failed first initialization retry', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mentory-state-bootstrap-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const empty = path.join(root,'empty');
  const store = createStore({dataDir:empty});
  await store.init();
  assert.ok((await stat(path.join(empty,'state.json'))).isFile());

  const partial = path.join(root,'partial');
  await mkdir(path.join(partial,'headteacher'),{recursive:true});
  await writeFile(path.join(partial,'headteacher','identity.md'),'部分投影');
  await writeFile(path.join(partial,BOOTSTRAP_MARKER),'{"startedAt":"fixture"}',{mode:0o600});
  const recovery = createStore({dataDir:partial});
  await recovery.init();
  assert.ok((await stat(path.join(partial,'state.json'))).isFile());
});
