import { readFile } from 'node:fs/promises';

// Frozen classroom examples used to exercise legacy widget compatibility.
const lessons = {
  ode:['spiral-stability','同一圈起点会走向哪里'],
  accounting:['journal-cash-accrual','把一笔赊销走过三张报表'],
  micro:['isoquant-cost','沿着等产量线找最低成本'],
  probability:['joint-draw','锁定金色枚数，概率怎样重算'],
};

export async function showcaseWidgets() {
  const load = file => readFile(new URL(file,import.meta.url),'utf8');
  const [style,shared] = await Promise.all([load('classroom.css'),load('drawing.js')]);
  const widgets = {};
  for (const [key,[blockId,title]] of Object.entries(lessons)) {
    const lesson = await load(key+'.html');
    const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'+
      '<meta name="viewport" content="width=device-width,initial-scale=1"><style>'+style+
      '</style></head><body class="'+key+'"><script>'+shared+'</script>'+lesson+'</body></html>';
    widgets[key]={kind:'html',blockId,title,html};
  }
  return widgets;
}
