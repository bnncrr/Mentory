import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createStore } from '../server/store.mjs';

test('目录和学习记录更新后，普通 Markdown 正文仍在', async t => {
  const root = await fs.mkdtemp(join(tmpdir(),'mentory-manual-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const store = createStore({dataDir:join(root,'data')});
  await store.init();
  const {course} = await store.createCourse({name:'任意课程'});
  for (const name of ['INDEX.md','LEARNING.md']) {
    const file=join(course.workDir,name);
    await fs.appendFile(file,'\n手写内容 '+name+'\n');
  }
  await store.addLearningRecord(course.id,{summary:'一条新记录'});
  for (const name of ['INDEX.md','LEARNING.md']) {
    const text=await fs.readFile(join(course.workDir,name),'utf8');
    assert.equal(text.split('手写内容 '+name).length-1,1,name);
    if(name==='INDEX.md')assert.match(text,/<!-- MENTORY:CATALOG:END -->\n\n手写内容/);
    else assert.match(text,/<!-- MENTORY:MANUAL:START -->/);
  }
});
