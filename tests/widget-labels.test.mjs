import assert from 'node:assert/strict';
import test from 'node:test';
import {editableWidgetLabels,reviseWidgetLabels} from '../server/widget-labels.mjs';

test('只有指明的结构化标注可改，程序、保存的操作和其他同名文字均保留',()=>{
  const script='<script>const y="成本差（同一单位）"</script>';
  const html=script+'<span class="axis-label">成本差（同一单位）</span><p class="axis-label horizontal-axis">q &gt; 0</p>';
  const original={id:'card',title:'原图',widget:{kind:'jsxgraph',html,state:{app:{q:3.9}}}};
  assert.deepEqual(editableWidgetLabels(original),{title:'原图',yLabel:'成本差（同一单位）',xLabel:'q > 0'});
  const revised=reviseWidgetLabels(original,[
    {field:'yLabel',to:'费用 & 单位产量费用'},
    {field:'xLabel',to:'0 < q < 9'},{field:'title',to:'修订图'},
  ]);
  assert.equal(revised.id,'card');
  assert.deepEqual(revised.widget.state.app,{q:3.9});
  assert.equal(revised.widget.html,script+'<span class="axis-label">费用 &amp; 单位产量费用</span><p class="axis-label horizontal-axis">0 &lt; q &lt; 9</p>');
  assert.deepEqual(editableWidgetLabels(revised),{title:'修订图',yLabel:'费用 & 单位产量费用',xLabel:'0 < q < 9'});
  assert.equal(original.widget.html,html);
});

test('遇到重复、动态标注或非内置构图，整组精确修改可安全失败',()=>{
  const repeated='<span class="axis-label">长度</span>';
  const dynamic='<p class="axis-label horizontal-axis"><em>数量</em></p>';
  const graph={title:'原图',widget:{kind:'jsxgraph',html:repeated+repeated+dynamic}};
  const custom={...graph,widget:{...graph.widget,kind:'html'}};
  for(const card of [graph,custom]){
    assert.deepEqual(editableWidgetLabels(card),{title:'原图'});
    assert.throws(()=>reviseWidgetLabels(card,[{field:'title',to:'不会保存'},{field:'yLabel',to:'时间'}]),/不存在或重复/);
    assert.throws(()=>reviseWidgetLabels(card,[{field:'title',to:'不会保存'},{field:'title',to:'重复'}]),/不存在或重复/);
    assert.equal(card.title,'原图');
    assert.equal(reviseWidgetLabels(card,[{field:'title',to:'新标题'}]).widget.html,card.widget.html);
  }
});
