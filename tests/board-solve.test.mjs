import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createStore } from '../server/store.mjs';
import { teachingTools } from '../server/teaching-tools.mjs';

const problem = {
  title: '第 3 题',
  statement: '一辆车在 $2$ 小时内匀速行驶 $60$ 千米。求它的速度。',
  work: '$$v=\\frac{s}{t}$$\n\n$$v=\\frac{60}{2}=30\\;\\mathrm{km/h}$$',
};

async function classroom(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'mindalong-board-solve-'));
  t.after(() => rm(dataDir, {recursive:true, force:true}));
  const store = createStore({dataDir});
  await store.init();
  const {course, teacher} = await store.createCourse({name:'匀速运动'});
  const run = {id:'turn-1', requestId:'student-message-1'};
  const tools = teachingTools({store, teacher, course, run});
  const call = (name, args) => tools.find(tool => tool.name === name).execute(args);
  const board = () => store.getBoard(teacher.id);
  return {store, teacher, course, run, tools, call, board};
}

test('题面和解答必须成对提交，同一空白页一次保存并可在重启后阅读', async t => {
  const {store, teacher, tools, call, board} = await classroom(t);
  const before = board();
  assert.deepEqual(tools.find(tool => tool.name === 'board_solve').parameters.required, ['statement']);
  for (const args of [{work:problem.work}, {statement:problem.statement}, {...problem, statement:'  \n'}, {...problem, work:'x'.repeat(120001)}]) {
    await assert.rejects(call('board_solve', args));
    assert.deepEqual(board(), before);
  }
  await assert.rejects(call('board_solve', {...problem, pageId:'missing-page'}), /找不到指定/);
  assert.deepEqual(board(), before);

  const [receipt, concurrentRetry] = await Promise.all([call('board_solve', problem), call('board_solve', problem)]);
  assert.deepEqual(concurrentRetry, receipt);
  assert.equal(receipt.pageId, before.currentPageId);
  const saved = board();
  assert.equal(saved.pages.length, 1);
  assert.equal(saved.version, before.version + 1);
  assert.equal(saved.pages[0].title, problem.title);
  assert.deepEqual(saved.pages[0].blocks, [
    {id:receipt.statementBlockId, type:'markdown', placedBy:'teacher', boardRole:'statement', markdown:problem.statement},
    {id:receipt.workBlockId, type:'markdown', placedBy:'teacher', boardRole:'work', markdown:problem.work},
  ]);
  const restored = createStore({dataDir:store.dataDir});
  await restored.init();
  assert.deepEqual(restored.getBoard(teacher.id), saved);
});

test('列式支持一行一式，每一行都必须有效，与整篇作答只能选一种', async t => {
  const {call, board} = await classroom(t);
  const {statement} = problem;
  const lines = [String.raw`v=\frac{s}{t}`, String.raw`v=\frac{60}{2}`, String.raw`v=30\;\mathrm{km/h}`];
  const before = board();
  for (const args of [
    {lines, work:problem.work}, {lines:[]}, {lines:[lines[0], '  ']},
    {lines:[42]}, {lines:'v=30'}, {lines:['x'.repeat(120001)]}, {},
  ]) {
    await assert.rejects(call('board_solve', {statement, ...args}));
    assert.deepEqual(board(), before);
  }
  await assert.rejects(call('board_solve', {statement, lines:[lines[0], String.raw`\frac{60}{`]}), /第 2 行公式/);
  assert.deepEqual(board(), before);
  const receipt = await call('board_solve', {statement, lines});
  const page = board().pages[0];
  assert.deepEqual(page.blocks.map(block => block.id), [receipt.statementBlockId, receipt.workBlockId]);
  const displayedLines = [...page.blocks[1].markdown.matchAll(/\$\$\s*([\s\S]*?)\s*\$\$/g)];
  assert.deepEqual(displayedLines.map(match => match[1]), lines);
  assert.equal(page.blocks[1].markdown.replace(/\$\$[\s\S]*?\$\$/g, '').trim(), '');
});

for (const [field, content] of [
  ['ink', {id:'stroke', color:'#135', width:2, points:[[10,20],[30,40]]}],
  ['notes', {id:'my-note', text:'先算总路程。'}],
  ['blocks', {id:'previous', type:'markdown', markdown:'我的尝试'}],
]) {
  test('黑板原页只有 ' + field + ' 时给新题另开一页，保留原作', async t => {
    const {store, teacher, call, board} = await classroom(t);
    const draft = board();
    draft.pages[0][field].push(content);
    const previous = await store.saveBoard(teacher.id, draft);
    const receipt = await call('board_solve', problem);
    const saved = board();
    assert.notEqual(receipt.pageId, previous.currentPageId);
    assert.equal(saved.currentPageId, receipt.pageId);
    assert.equal(saved.pages.length, 2);
    assert.deepEqual(saved.pages[0], previous.pages[0]);
    assert.deepEqual(saved.pages[1].blocks.map(block => block.boardRole), ['statement', 'work']);
  });
}

test('指定有学生批注的页面时把题面和作答追加在原解后', async t => {
  const {store, teacher, call, board} = await classroom(t);
  const original = board().currentPageId;
  await call('board_write', {title:'我做的练习', blockId:'attempt', markdown:'我的原解'});
  const draft = board();
  draft.pages[0].notes.push({id:'question', text:'单位怎么换算？'});
  await store.saveBoard(teacher.id, draft);
  await call('board_new_page', {title:'另一个问题'});
  const before = board();
  const receipt = await call('board_solve', {pageId:original, statement:problem.statement, work:problem.work});
  const saved = board();
  assert.equal(receipt.pageId, original);
  assert.equal(saved.currentPageId, original);
  assert.deepEqual(saved.pages[1], before.pages[1]);
  const [page] = saved.pages;
  assert.equal(page.title, '我做的练习');
  assert.deepEqual(page.notes, before.pages[0].notes);
  assert.deepEqual(page.blocks.map(block => block.id), ['attempt',receipt.statementBlockId,receipt.workBlockId]);
  assert.deepEqual(page.blocks[0], before.pages[0].blocks[0]);
});

test('题面和解答可单独修订，重试保留后来的订正和学生当前打开的另页', async t => {
  const {store, teacher, course, run, call, board} = await classroom(t);
  const {pageId, statementBlockId, workBlockId} = await call('board_solve', problem);
  const firstCorrection={pageId, blockId:statementBlockId, markdown:problem.statement.replace('一辆车','一辆客车')};
  const receipt=await call('board_write', firstCorrection);
  const original=await call('board_read',{pageId,blockId:workBlockId});
  assert.equal(original.block.markdown,problem.work);
  assert.equal(Object.hasOwn(original,'revision'),false);
  await call('board_write', {pageId, blockId:workBlockId, markdown:'$$v=30\\;\\mathrm{km/h}$$'});
  const newPage = await call('board_new_page', {title:'下一题'});
  const beforeRetry = board();

  const restored = createStore({dataDir:store.dataDir});
  await restored.init();
  const retriedTools = teachingTools({store:restored, teacher, course, run:{...run, id:'restarted-turn'}});
  const replay=await retriedTools.find(tool=>tool.name==='board_write').execute(firstCorrection);
  assert.equal(replay.replayed,true);
  assert.equal(replay.version,receipt.version);
  assert.equal(replay.currentVersion,beforeRetry.version);
  const retry = await retriedTools.find(tool => tool.name === 'board_solve').execute(problem);
  assert.deepEqual([retry.pageId, retry.statementBlockId, retry.workBlockId], [pageId, statementBlockId, workBlockId]);
  const saved = restored.getBoard(teacher.id);
  assert.deepEqual(saved, beforeRetry);
  assert.equal(saved.currentPageId, newPage.pageId);
  assert.deepEqual(saved.pages[0].blocks.map(({boardRole, markdown}) => [boardRole, markdown]), [
    ['statement', problem.statement.replace('一辆车', '一辆客车')],
    ['work', '$$v=30\\;\\mathrm{km/h}$$'],
  ]);
});

test('题面被删除或整页被清空后，旧请求重试说明现状并保留删除结果', async t => {
  const {call, board} = await classroom(t);
  const {pageId, statementBlockId} = await call('board_solve', problem);
  for (const args of [{pageId, blockId:statementBlockId}, {pageId, clearPage:true}]) {
    await call('board_erase', args);
    const beforeRetry = board();
    await assert.rejects(call('board_solve', problem), /已保存过，之后有内容被移除/);
    assert.deepEqual(board(), beforeRetry);
  }
});

test('班主任和课程群均无法取得私教的上板工具', async t => {
  const {store, course, teacher, run} = await classroom(t);
  const second = await store.addCourseTeacher(course.id, {name:'实验老师'});
  const group = await store.createGroup(course.id, {name:'两位老师', teacherIds:[teacher.id, second.id]});
  for (const contact of [store.getTeacher('advisor'), group]) {
    const tools = teachingTools({store, teacher:contact, course:contact.courseId && course, run});
    assert.ok(!tools.some(tool => tool.name.startsWith('board_')), contact.name);
  }
});

test('同题补写算式时，完整题干仍在原页首，补式紧接题干并保留原作答', async t => {
  const {call, board} = await classroom(t);
  const {pageId, statementBlockId, workBlockId} = await call('board_solve', problem);
  const [statement, work] = board().pages[0].blocks;
  const extra = await call('board_write', {
    pageId, blockId:'distance', markdown:'$$s=60\\;\\mathrm{km}$$', beforeBlockId:statementBlockId,
  });
  const saved = board();
  const blocks = saved.pages[0].blocks;
  assert.deepEqual(blocks.map(block => block.id), [statementBlockId, extra.blockId, workBlockId]);
  assert.deepEqual(extra.blockOrder, blocks.map(block => block.id));
  assert.deepEqual(blocks[0], statement);
  assert.deepEqual(blocks[2], work);

  await assert.rejects(call('board_write', {pageId, blockId:statementBlockId, beforeBlockId:''}), /题干固定在本页开头/);
  assert.deepEqual(board(), saved);
});

test('普通页没有固定题干，后写的算式可以移到第一行，再移回页末', async t => {
  const {call, board} = await classroom(t);
  await call('board_write', {blockId:'rate', markdown:'$$v=s/t$$'});
  await call('board_write', {blockId:'distance', markdown:'$$s=vt$$'});
  await call('board_write', {blockId:'distance', beforeBlockId:'rate'});
  assert.deepEqual(board().pages[0].blocks.map(block => block.id), ['distance', 'rate']);
  await call('board_write', {blockId:'distance', beforeBlockId:''});
  assert.deepEqual(board().pages[0].blocks.map(block => block.id), ['rate', 'distance']);
});

test('整题成功入库才在本轮记录 savedSolution，新轮的失败不继承或写入标记', async t => {
  const {store, teacher, course, run, call, board} = await classroom(t);
  await store.saveRun({...run, teacherId:teacher.id, status:'running'});
  assert.equal(store.getRun(run.id).savedSolution, undefined);
  await call('board_solve', problem);
  assert.equal(store.getRun(run.id).savedSolution, true);
  const next = await store.saveRun({id:'turn-2', requestId:'student-message-2', teacherId:teacher.id, status:'running'});
  const nextSolve = teachingTools({store, teacher, course, run:next}).find(tool => tool.name==='board_solve');
  assert.equal(next.savedSolution, undefined);
  const before = board();
  await assert.rejects(nextSolve.execute({...problem, pageId:'missing-page'}), /找不到指定/);
  assert.deepEqual(board(), before);
  const reopened = createStore({dataDir:store.dataDir});
  await reopened.init();
  assert.equal(reopened.getRun(run.id).savedSolution, true);
  assert.equal(reopened.getRun(next.id).savedSolution, undefined);
});
