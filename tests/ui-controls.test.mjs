import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';

test('控件层保持最后加载且不再出现课程首页通配覆盖', async () => {
  const [html,upgrade,controls,stage]=await Promise.all([
    readFile('public/index.html','utf8'),
    readFile('public/ui-upgrade.css','utf8'),
    readFile('public/ui-controls.css','utf8'),
    readFile('public/video-stage.js','utf8'),
  ]);
  const sheets=[...html.matchAll(/<link[^>]+href="\/([^"]+\.css)"/g)].map(match=>match[1]);
  assert.equal(sheets.at(-1),'ui-controls.css','ui-controls.css 必须是最后一个样式表');
  assert.equal(/\.course-home-actions\s*>\s*\*/.test(upgrade),false,'不能用通配符替代控件角色');
  assert.match(controls,/\.ui-control--primary/);
  assert.match(controls,/\.ui-field/);
  assert.match(stage,/class="ui-control ui-control--/);
});
