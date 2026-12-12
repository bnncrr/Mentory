import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {advisorOverview,buildHeatmapModel} from '../public/planner.js';

const day=(year,month,date)=>new Date(year,month-1,date,12);
const scope={courses:[{id:'c',name:'验收课'}],teachers:[{id:'t',courseId:'c'}]};
const at=(year,month,date)=>buildHeatmapModel(scope,day(year,month,date));

test('班主任总览在近一年没有学习时仍显示可选的空网格，空日程继续隐藏',()=>{
  const now=day(2026,12,1);
  for(const activity of [undefined,{}, {'2026-12-01':{advisor:0}}, {'2024-01-01':{advisor:2}}]){
    const html=advisorOverview({activity},now);
    assert.match(html,/学习足迹[\s\S]*<strong>0<\/strong>[\s\S]*从今天开始记录你的学习足迹[\s\S]*课程空间/);
    assert.doesNotMatch(html,/overview-agenda/);
    assert.equal((html.match(/class="heat-cell"[^>]*data-level="0"/g)||[]).length,366);
    assert.equal((html.match(/class="heat-future"/g)||[]).length,5);
    assert.match(html,/data-day="2026-12-01" data-level="0" tabindex="0"/);
  }
});

test('学习足迹固定 53 周，按本地日期移动，周内月初和跨年不漏标',()=>{
  const tuesday=at(2026,12,1);
  assert.equal(tuesday.weeks.length,53);
  assert.ok(tuesday.weeks.every(week=>week.length===7));
  assert.equal(new Date(tuesday.weeks[0][0].key+'T12:00:00').getDay(),1);
  assert.equal(tuesday.weeks[52][1].key,'2026-12-01');
  assert.equal(tuesday.weeks[52].filter(cell=>cell.future).length,5);
  assert.deepEqual(tuesday.months.slice(-2),[{column:47,month:11,year:2026},{column:52,month:12,year:2026}]);
  const monday=at(2026,12,7);
  assert.equal(monday.weeks[0][0].key,tuesday.weeks[1][0].key);
  assert.equal(monday.weeks[52].filter(cell=>cell.future).length,6);
  assert.deepEqual(at(2026,11,1).months.at(-1),{column:52,month:11,year:2026});
  assert.deepEqual(at(2027,1,1).months.at(-1),{column:52,month:1,year:2027});
  for(const model of [tuesday,monday,at(2024,9,30),at(2027,1,1),at(2023,1,1)]){
    assert.equal(model.months.length,12);
    assert.equal(new Set(model.months.map(({month})=>month)).size,12);
    for(const {column,month,year} of model.months){
      const prefix=year+'-'+String(month).padStart(2,'0')+'-';
      assert.equal(column,model.weeks.findIndex(week=>week.some(cell=>!cell.future&&cell.key.startsWith(prefix))));
    }
  }
});

test('学习足迹按已知学习轮数分五档，日提示使用完整中文日期',()=>{
  const now=day(2026,12,1), state={...scope,activity:{
    '2026-12-01':{t:1}, '2026-11-30':{t:22}, '2026-11-29':{advisor:12},
    '2026-11-27':{t:3,advisor:3}, '2026-11-26':{t:2}, '2026-11-25':{t:3},
    '2026-11-24':{t:5}, '2026-11-23':{t:10}, '2026-11-22':{t:11},
  }};
  const model=buildHeatmapModel(state,now);
  const cells=new Map(model.weeks.flat().map(cell=>[cell.key,cell]));
  const keys=['2026-12-01',...[30,29,28,27,26,25,24,23,22,21].map(d=>'2026-11-'+d)];
  assert.deepEqual(keys.map(key=>cells.get(key).level),[1,4,4,0,3,1,2,2,3,4,0]);
  assert.equal(model.activeDays,9);
  assert.equal(model.streak,3);
  assert.match(cells.get('2026-12-01').label,/周二 · 完成 1 轮学习（验收课 1 轮）/);
  assert.match(cells.get('2026-11-28').label,/周六 · 这天没有学习记录/);
  assert.equal(cells.get('2026-12-01').title,'2026年12月1日 · 学习 1 次');
  assert.equal(cells.get('2026-11-27').title,'2026年11月27日 · 学习 6 次');
  assert.equal(cells.get('2026-11-21').title,'2026年11月21日 · 没有学习记录');
  assert.equal(cells.get('2026-12-02').title,'2026年12月2日 · 没有学习记录');
  const html=advisorOverview(state,now);
  assert.doesNotMatch(html,/回执|部分记录|tokens|49,999|3,000,000|费用/);
  assert.match(html,/连续学习 3 天/);
  assert.match(html,/少.*多/);
  assert.deepEqual([...html.matchAll(/<i data-level="\d" aria-hidden="true" title="([^"]+)"/g)].map(match=>match[1]),
    ['0 次','1–2 次','3–5 次','6–10 次','10 次以上']);
});

test('模型用量页文案使用对话和统计术语',async()=>{
  const source=await readFile(new URL('../public/model-usage.js',import.meta.url),'utf8');
  assert.doesNotMatch(source,/回执|核对|核准|复核|审校|草稿|证据链/);
});
