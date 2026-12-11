import assert from 'node:assert/strict';
import test from 'node:test';
import {appendBoardCopy, boardCopyPages, mergeBoardDraft} from '../public/board-drafts.js';

const mark = (id, color='#357cb1') => ({id, color, author:'student', points:[[120,140],[220,160]],
  anchor:{targets:[{blockId:'question'}]}});
const question = {id:'question', type:'markdown', markdown:'$x^2=4$'};
function paper() {
  return {version:3,currentPageId:'a',pages:[
    {id:'a',title:'原题',width:1000,height:720,blocks:[question],ink:[mark('old')],notes:[]},
    {id:'b',title:'另一题',width:1000,height:720,blocks:[],ink:[],notes:[]},
  ]};
}

test('recovery merges only exact student ink additions and keeps unrelated latest changes', () => {
  const base=paper(), draft=structuredClone(base), latest=structuredClone(base);
  draft.pages[0].ink.push(mark('new'));
  draft.currentPageId='b';
  latest.version=5;
  latest.pages[0].ink.push(mark('parallel','#d65c56'));
  latest.pages[1].notes.push({id:'teacher-note',text:'另一页上的新提示'});
  const merged=mergeBoardDraft(base,draft,latest);
  assert.deepEqual(merged.pages[0].ink.map(item=>item.id),['old','parallel','new']);
  assert.deepEqual(merged.pages[1],latest.pages[1]);
  assert.equal(merged.currentPageId,latest.currentPageId);
  assert.deepEqual(mergeBoardDraft(base,draft,merged),merged);
  assert.equal(latest.pages[0].ink.length,2);
});


test('recovery requires identical original layout and rejects removal, other edits, and collisions', () => {
  const base=paper(), draft=structuredClone(base);
  draft.pages[0].ink.push(mark('blue'));
  for (const edit of [
    board=>board.pages.shift(),
    board=>board.pages[0].title='新版题面',
    board=>board.pages[0].blocks[0].markdown='完全不同的题目',
    board=>board.pages[0].width+=2,
    board=>board.pages[0].height+=2,
    board=>board.pages[0].ink.shift(),
    board=>board.pages[0].ink.push(mark('blue','#2d8768')),
  ]) {
    const latest=structuredClone(base);
    edit(latest);
    assert.equal(mergeBoardDraft(base,draft,latest),null);
  }
  for (const edit of [
    board=>board.pages.reverse(),
    board=>board.pages[1].notes.push({id:'note',text:'草稿里的便签'}),
    board=>board.pages[0].ink[0].points[0]=[1,1],
    board=>board.pages[0].ink[1].author='teacher',
  ]) {
    const local=structuredClone(draft);
    edit(local);
    assert.equal(mergeBoardDraft(base,local,base),null);
  }
  assert.equal(mergeBoardDraft(null,draft,base),null);
});

test('copy pages retain original work and use independent page, content, and anchor IDs', () => {
  const base=paper(), board=structuredClone(base), extra=mark('blue');
  board.pages[0].ink.push(extra);
  const record={base,board};
  const [copy, ...others]=boardCopyPages(record,'copy-id');
  assert.deepEqual(others,[]);
  assert.notEqual(copy.id,base.pages[0].id);
  assert.notEqual(copy.blocks[0].id,'question');
  assert.equal(copy.blocks[0].markdown,question.markdown);
  assert.equal(copy.ink[1].anchor.targets[0].blockId,copy.blocks[0].id);
  assert.deepEqual(copy.ink[1].points,extra.points);
  assert.deepEqual(boardCopyPages(record,'copy-id'),[copy]);
  assert.equal(boardCopyPages({board},'copy-id').length,2);
  const recovered=appendBoardCopy(base,[copy]);
  assert.deepEqual(appendBoardCopy(recovered,[copy]),recovered);
  const changed=structuredClone(recovered);
  changed.pages[2].blocks[0].markdown='恢复以后老师另作了修改';
  assert.throws(()=>appendBoardCopy(changed,[copy]),/已经改动/);
  const full={...base,pages:Array.from({length:100},(_,i)=>({...base.pages[0],id:String(i)}))};
  assert.throws(()=>appendBoardCopy(full,[copy]),/页数已满/);
});
