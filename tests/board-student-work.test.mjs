import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createStore } from '../server/store.mjs';
import { teachingTools } from '../server/teaching-tools.mjs';

const studentWork = {id:'student-work',type:'markdown',placedBy:'student',markdown:'我的第一步是 2x=6。'};
const teacherWork = {id:'teacher-work',type:'markdown',placedBy:'teacher',markdown:'教师写下 x=3。'};
const stroke = {id:'stroke',author:'student',points:[[12,20],[28,20]],color:'#445566',width:2};
const note = {id:'note',author:'student',text:'我还要检查这一步。',x:12,y:48};
const signal = new AbortController().signal;
const proposal = {id:'teacher-reply',role:'assistant',text:'继续看这一步。'};
const published = {status:'complete'};

async function classroom(t) {
  const dataDir = await mkdtemp(join(tmpdir(),'mentory-student-work-'));
  t.after(() => rm(dataDir,{recursive:true,force:true}));
  const store = createStore({dataDir});
  await store.init();
  const {course,teacher} = await store.createCourse({name:'隔离作业纸'});
  const board = store.getBoard(teacher.id);
  const page = board.pages[0];
  page.blocks.push(studentWork,teacherWork);
  page.ink.push(stroke);
  page.notes.push(note);
  const live = await store.saveBoard(teacher.id,board);
  const start = (id,fields = {}) => store.saveRun({id,teacherId:teacher.id,status:'running',userMessageId:'same-question',...fields});
  const callFor = run => {
    const tools = teachingTools({store,teacher,course,run,signal});
    return (name,args) => tools.find(tool => tool.name === name).execute(args);
  };
  const settle = run => store.settlePrivateTurn(run,proposal,published,signal);
  return {store,teacher,live,start,callFor,settle};
}

test('有学生笔迹的页面可追加，清除笔迹并重启仍保护原页',async t=>{
  const {store,teacher,live,start,callFor,settle} = await classroom(t);
  const run=await start('student-work-protection');
  const call=callFor(run);
  const target={blockId:studentWork.id};
  await assert.rejects(call('board_write',{...target,markdown:'教师代写。'}),/学生/);
  await assert.rejects(call('board_write',{...target,beforeBlockId:''}),/学生/);
  await assert.rejects(call('board_widget',{...target,kind:'steps',steps:['查看题面']}),/学生/);
  await assert.rejects(call('board_write',{blockId:teacherWork.id,markdown:'尝试覆盖'}),{code:'BOARD_PAGE_APPEND_ONLY'});
  await assert.rejects(call('board_erase',{clearPage:true}),{code:'BOARD_PAGE_APPEND_ONLY'});
  assert.deepEqual(store.getBoard(teacher.id),live);

  const receipt=await call('board_write',{blockId:'correction',markdown:'x=6/2=3'});
  assert.deepEqual(store.getBoard(teacher.id).pages[0].blocks.slice(0,2),[studentWork,teacherWork]);
  assert.equal(store.getBoard(teacher.id).pages[0].blocks.at(-1).id,receipt.blockId);
  await settle(run);
  const board=store.getBoard(teacher.id);
  board.pages[0].ink=[];
  board.pages[0].notes=[];
  delete board.pages[0].teacherAppendOnly;
  const saved=await store.saveBoard(teacher.id,board,{expectedVersion:board.version});
  assert.equal(saved.pages[0].teacherAppendOnly,true);
  assert.deepEqual(saved.pages[0].ink,[]);
  const reopened=await createStore({dataDir:store.dataDir}).init();
  const next=await reopened.saveRun({id:'after-restart',teacherId:teacher.id,status:'running'});
  const tools=teachingTools({store:reopened,teacher,run:next});
  await assert.rejects(tools.find(tool=>tool.name==='board_write').execute({blockId:'correction',markdown:'覆盖'}),
    {code:'BOARD_PAGE_APPEND_ONLY'});
  assert.deepEqual(reopened.getBoard(teacher.id),saved);
});

test('图片不能占用推导块的编号，新增图片直接保存到老师板书',async t => {
  const {store,teacher,live,start,callFor,settle} = await classroom(t);
  const run = await start('image-staging');
  const call = callFor(run);
  const url = '/files/courses/fixture/exercise.png';
  await assert.rejects(call('board_image',{url,blockId:teacherWork.id}),/已有/);
  await assert.rejects(call('board_image',{url,blockId:studentWork.id}),/已有|学生/);
  const receipt = await call('board_image',{url,blockId:'exercise-image',title:'教材第二题配图'});
  assert.equal(receipt.blockId,'exercise-image');
  assert.deepEqual(store.getRun(run.id).writtenBlocks,[{pageId:live.currentPageId,blockId:'exercise-image'}]);
  assert.equal(store.getBoard(teacher.id).pages[0].blocks.at(-1).url,url);
});
