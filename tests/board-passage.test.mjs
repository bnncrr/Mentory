import assert from 'node:assert/strict';
import {test} from 'node:test';
import {boardReferenceHash} from '../public/board-reference.js';
import {boardReferenceEvidence,resolveBoardReferences} from '../server/board-history.mjs';

const teacher={role:'tutor'};
const boardWith=block=>({pages:[{id:'page',title:'题页',blocks:[block]}]});
async function reference(block) {
  return {pageId:'page',blockId:block.id,sourceHash:await boardReferenceHash(block)};
}
const selection=(text,quote,from=0)=>{
  const start=text.indexOf(quote,from);
  assert.ok(start>=0);
  return {start,end:start+quote.length,quote};
};

test('重复文本以字符位置区分，短引文由服务端核对并附上近邻原文',async()=>{
  const block={id:'proof',type:'markdown',title:'换元',markdown:'取这一支。\n\n在 **第二问** 中，取这一支。令 $u=x+y$ 后继续。'};
  const canonical='换元\n取这一支。\n在 第二问 中，取这一支。令 \\(u=x+y\\) 后继续。\n';
  const source=boardWith(block), identity=await reference(block);
  const phrase='取这一支。令 \\(u=x+y\\)';
  const first={...identity,passage:selection(canonical,'取这一支。')};
  const mixed={...identity,passage:selection(canonical,phrase)};
  const resolved=resolveBoardReferences(teacher,source,{boardReferences:[first,mixed,mixed]});
  assert.equal(resolved.length,2);
  assert.deepEqual(resolved.map(ref=>ref.passage),[first.passage,mixed.passage]);
  const secondEvidence=boardReferenceEvidence(source,resolved[1],'original-message');
  assert.deepEqual(secondEvidence.passage,{...mixed.passage,before:'换元\n取这一支。\n在 第二问 中，',after:' 后继续。\n'});
  assert.equal(secondEvidence.messageId,'original-message');
  const invalid=[{...mixed.passage,quote:'伪造选文'},{...selection(canonical,'u=x')},selection(canonical,'取这一支。令 \\(u=')];
  for(const passage of invalid){
    assert.throws(()=>resolveBoardReferences(teacher,source,{boardReference:{...identity,passage}}),
      {code:'BOARD_REFERENCE_CHANGED'});
  }
  assert.throws(()=>resolveBoardReferences({role:'advisor'},source,{boardReference:first}),{code:'BOARD_REFERENCE_INVALID'});
  assert.throws(()=>resolveBoardReferences(teacher,source,{boardReference:first,boardReferences:[mixed]}),{code:'BOARD_REFERENCE_INVALID'});
  const changed=boardWith({...block,markdown:'改写后 '+block.markdown});
  assert.throws(()=>resolveBoardReferences(teacher,changed,{boardReferences:[first,mixed]}),{code:'BOARD_REFERENCE_CHANGED'});
  assert.throws(()=>boardReferenceEvidence(changed,resolved[1],'original-message'),/无法核对/);
});

test('历史 HTML 选文解码实体，保留内联公式和原文位置',async()=>{
  const block={id:'legacy',type:'html',html:'<p>取 <b>A &amp; B</b> 与 $x&lt;y$ 后继续</p><p hidden>隐藏提示</p><p>第二段继续</p>'};
  const identity=await reference(block);
  const full='取 A & B 与 \\(x<y\\) 后继续\n第二段继续\n';
  const selected=selection(full,'A & B 与 \\(x<y\\) 后继续\n第二段');
  const [resolved]=resolveBoardReferences(teacher,boardWith(block),{boardReference:{...identity,passage:selected}});
  assert.deepEqual(resolved.passage,selected);
  assert.deepEqual(boardReferenceEvidence(boardWith(block),resolved,'m').passage,{...selected,before:'取 ',after:'继续\n'});
});

test('数字比例按整个公式保存选区，拒绝半截引用',async()=>{
  const block={id:'weights',type:'markdown',markdown:'权重 $1:1:1:1$。接着核对 $x+y$。'};
  const identity=await reference(block);
  const full='权重 $1:1:1:1$。接着核对 \\(x+y\\)。\n';
  const passages=[selection(full,'$1:1:1:1$'),selection(full,'接着核对 \\(x+y\\)')];
  const board=boardWith(block);
  const resolved=resolveBoardReferences(teacher,board,{boardReferences:passages.map(passage=>({...identity,passage}))});
  assert.deepEqual(resolved.map(ref=>ref.passage),passages);
  assert.equal(boardReferenceEvidence(board,resolved[1],'m').passage.before,'权重 $1:1:1:1$。');
  assert.throws(()=>resolveBoardReferences(teacher,board,{boardReference:{...identity,passage:selection(full,'1:1:1',5)}}),
    {code:'BOARD_REFERENCE_CHANGED'});
});

test('旧板书的公式外层可引用，折叠正文与相邻选文的上下文分开',async()=>{
  const block={id:'conditions',type:'html',html:'<p>第一步先选分支</p><details><summary>提示</summary><div class="katex-display">先用 $x&lt;y$ 再切分。</div></details><p>接着比较积分</p>'};
  const identity=await reference(block);
  const full='第一步先选分支\n提示\n先用 \\(x<y\\) 再切分。\n接着比较积分\n';
  const before={...identity,passage:selection(full,'第一步先选分支')};
  const inside={...identity,passage:selection(full,'先用 \\(x<y\\)')};
  const [original,disclosed]=resolveBoardReferences(teacher,boardWith(block),{boardReferences:[before,inside]});
  assert.equal(boardReferenceEvidence(boardWith(block),original,'m').passage.after,'\n');
  const evidence=boardReferenceEvidence(boardWith(block),disclosed,'m').passage;
  assert.equal(evidence.before,'');
  assert.equal(evidence.after,' 再切分。\n');
});

import {locateBoardMark} from '../public/board-anchors.js';
import {readTeachingBoard} from '../server/board-history.mjs';

test('圈画保留全部实际命中，按原提交回读后续落点',async()=>{
  const box={left:0,top:0,right:60,bottom:60};
  const mark={id:'mark',x:20,y:20,author:'student',text:'这些地方'};
  const fragments=Array.from({length:36},(_,index)=>({kind:'text',ordinal:index+1,rects:[box],excerpt:()=>String(index+1)+'字'.repeat(500)}));
  mark.anchor=locateBoardMark(mark,[{blockId:'content',box,fragments}],'submission');
  assert.equal(mark.anchor.targets.length,36);
  const run={teacherId:'t',userMessageId:'u',submission:{board:{currentPageId:'page',pages:[{id:'page',notes:[mark]}]}}};
  const input={store:{},teacher:{id:'t'},run};
  const summary=await readTeachingBoard(input,{view:'marks',source:'submission'});
  assert.ok(summary.entries[0].anchor.nextTargetOffset>0);
  const first=await readTeachingBoard(input,{view:'targets',focusMarkId:'mark'});
  assert.ok(first.nextOffset>4 && first.nextOffset<36);
  const second=await readTeachingBoard(input,{view:'targets',focusMarkId:'mark',offset:first.nextOffset});
  assert.deepEqual([...first.entries,...second.entries].map(item=>item.ordinal),fragments.map(item=>item.ordinal));
  mark.anchor.moreTargets=true;
  assert.ok((await readTeachingBoard(input,{view:'targets',focusMarkId:'mark'})).incompleteOriginal);
});
