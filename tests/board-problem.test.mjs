import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createStore } from '../server/store.mjs';
import { teachingTools } from '../server/teaching-tools.mjs';

const statement=String.raw`求 $x>0$ 上的解：$x^2y''-3xy'+4y=x^2\ln x$，$y(1)=0$、$y'(1)=1$。`;
const lines=[String.raw`t=\ln x,\quad (D-2)^2Y=e^{2t}t`, String.raw`y=x^2\left(t+\frac{t^3}{6}\right)`];

async function classroom(t) {
  const dataDir=await mkdtemp(join(tmpdir(),'mentory-board-problem-'));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const store=createStore({dataDir});
  await store.init();
  const {course,teacher}=await store.createCourse({name:'常微分方程'});
  const access=(state,run)=>{
    const tools=teachingTools({store:state,teacher,course,run});
    return (name,args)=>tools.find(tool=>tool.name===name).execute(args);
  };
  async function turn(id) {
    const run=await store.saveRun({id,requestId:id,teacherId:teacher.id,status:'running'});
    return {run,call:access(store,run)};
  }
  return {store,teacher,access,turn,board:()=>store.getBoard(teacher.id)};
}

test('先上完整题面可以等待学生，重试不改变题页和上一题',async t=>{
  const {store,teacher,board,turn}=await classroom(t);
  const {call,run}=await turn('ask-one-step');
  const previous=board();
  previous.pages[0].notes.push({id:'old-work',text:'上次自己写到这里'});
  const before=await store.saveBoard(teacher.id,previous);
  for(const invalid of [{statement:' '},{statement,step:' '},{statement,pageId:'missing'}]){
    await assert.rejects(call('board_problem',invalid));
    assert.deepEqual(board(),before);
  }
  const args={title:'欧拉型方程',statement};
  const [opened,duplicate]=await Promise.all([call('board_problem',args),call('board_problem',args)]);
  assert.deepEqual(opened,duplicate);
  const saved=board();
  assert.equal(saved.version,before.version+1);
  assert.equal(saved.currentPageId,opened.pageId);
  assert.deepEqual(saved.pages[0],before.pages[0]);
  assert.deepEqual(saved.pages[1].blocks,[{
    id:opened.statementBlockId,type:'markdown',placedBy:'teacher',boardRole:'statement',markdown:statement,
  }]);
  assert.deepEqual(store.getRun(run.id).writtenBlocks,[{pageId:opened.pageId,blockId:opened.statementBlockId}]);
  assert.equal(store.getRun(run.id).savedSolution,undefined);
  assert.equal(await call('board_problem',args).then(reply=>reply.replayed),true);
  assert.deepEqual(board(),saved);
});

test('同一题页在重启后继续，完整解答保留学生笔迹与原提交',async t=>{
  const {store,teacher,board,turn,access}=await classroom(t);
  const warmup=await turn('warmup');
  const start={statement,step:'先令 $t=\\ln x$。'};
  const {pageId,statementBlockId,stepBlockId}=await warmup.call('board_problem',start);
  const studentBoard=board();
  studentBoard.pages[0].ink.push({id:'first-question',points:[[22,55],[31,58]]});
  studentBoard.pages[0].notes.push({id:'trial',text:"我把 $x^2y''$ 写成了 $Y''$。"});
  const submitted=await store.saveBoard(teacher.id,studentBoard,{expectedVersion:studentBoard.version});
  await store.addMessage(teacher.id,{id:'student-attempt',role:'user',submission:{board:submitted,pageId}});
  const next=await turn('explain');
  await assert.rejects(next.call('board_problem',{pageId,statement:'新题'}),/不同题面/);
  await assert.rejects(next.call('board_problem',{pageId,statement,step:'替换原来的一步'}),/board_write/);
  await assert.rejects(next.call('board_solve',{pageId,statement:statement.replace('>','<'),lines}),/题干与原题页不同/);
  const extra=await next.call('board_write',{pageId,markdown:String.raw`链式法则给出 $x^2y''=Y''-Y'$。`});
  const restored=createStore({dataDir:store.dataDir});
  await restored.init();
  const complete=await restored.saveRun({id:'complete',requestId:'complete',teacherId:teacher.id,status:'running'});
  const call=access(restored,complete);
  const args={pageId,statement,lines};
  const {workBlockId,...receipt}=await call('board_solve',args);
  assert.equal(receipt.statementBlockId,statementBlockId);
  const completed=restored.getBoard(teacher.id);
  assert.equal(completed.pages.length,1);
  assert.deepEqual(completed.pages[0].ink,submitted.pages[0].ink);
  assert.deepEqual(completed.pages[0].notes,submitted.pages[0].notes);
  assert.deepEqual(completed.pages[0].blocks.map(block=>block.id),[statementBlockId,stepBlockId,extra.blockId,workBlockId]);
  assert.deepEqual(restored.getRun(complete.id).writtenBlocks,[{pageId,blockId:workBlockId}]);
  assert.equal(restored.getRun(complete.id).savedSolution,true);
  const frozen=await call('board_read',{messageId:'student-attempt',pageId});
  assert.deepEqual(frozen.page.blocks.map(block=>block.id),[statementBlockId,stepBlockId]);
  assert.deepEqual(restored.getMessage(teacher.id,'student-attempt').submission.board,submitted);

  const {pageId:otherPage}=await call('board_new_page',{title:'下一题'});
  const retry=await call('board_solve',args);
  assert.equal(retry.workBlockId,workBlockId);
  assert.equal(restored.getBoard(teacher.id).currentPageId,otherPage);
  const beforeErase=restored.getBoard(teacher.id);
  await assert.rejects(call('board_erase',{pageId,blockId:statementBlockId}),{code:'BOARD_PAGE_APPEND_ONLY'});
  assert.equal((await call('board_solve',args)).workBlockId,workBlockId);
  assert.equal((await access(restored,warmup.run)('board_problem',start)).statementBlockId,statementBlockId);
  assert.deepEqual(restored.getBoard(teacher.id),beforeErase);
});
