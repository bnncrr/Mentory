import test from 'node:test';
import assert from 'node:assert/strict';
import {formatTopicPreview,omitReadingMarkers} from '../public/text-utils.js';

test('阅读只隐藏独立协议标记，保留代码示例、用户注释与其他正文',()=>{
  const marker='<!-- MENTORY:AGREEMENT:v2 -->';
  const example=['~~~ markdown',marker,'<!-- MINDALONG:MANAGED:END -->','<!-- MENTORY:CATALOG:END -->','~~~'].join('\n');
  const source=[marker,'# 全局学习约定','<!-- MENTORY:MANAGED:START -->','补充内容',
    '<!-- 自己的注释 -->',example,'<!-- MENTORY:MANUAL:START -->','<!-- MENTORY:CATALOG:START -->','<!-- MENTORY:CATALOG:END -->','末行'].join('\r\n');
  assert.equal(omitReadingMarkers(source),['# 全局学习约定','补充内容','<!-- 自己的注释 -->',example,'末行'].join('\r\n'));
  assert.equal(omitReadingMarkers(marker),'');
});

test('最近话题化为简短自然文本并保留路径、货币与文件名',()=>{
  assert.equal(formatTopicPreview(String.raw`**请看** $\frac{a}{b}\times\sqrt{x}$，以及 \(y\leq 2\)`),'请看 (a)/(b)×√(x)，以及 y≤ 2');
  assert.equal(formatTopicPreview(String.raw`\[x \ge 3\]`),'x ≥ 3');
  assert.equal(formatTopicPreview('从 $10 到 $20，见 input_file.py 和 [资料](/files/a.md)'),'从 $10 到 $20，见 input_file.py 和 资料');
  assert.equal(formatTopicPreview(String.raw`缺失右边的 \frac{`),'缺失右边的 公式');
});
