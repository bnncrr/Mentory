import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createApp } from '../server/app.mjs';

const project=path.resolve('.'), dir=path.join(project,'test-results','plan-document-'+Date.now());
await mkdir(dir,{recursive:true});
process.env.PLAYWRIGHT_BROWSERS_PATH=path.join(project,'.tools/browsers');
const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const app=await createApp({port:0,dataDir:path.join(dir,'data'),mock:true});
let browser;
try {
  const url=await app.listen(), {course}=await app.store.createCourse({name:'概率统计'});
  const noteId='notes', timeId='availability';
  await app.store.updatePlan({items:[
    {id:'review',title:'复习独立事件与条件概率',courseId:course.id,dueDate:'2026-11-23'},
    {id:'before',title:'整理课堂例题',parentId:'review',courseId:course.id},
    {id:noteId,title:'本周用简单的例子理解条件概率。'},
    {id:timeId,title:'周二、周四各 45 分钟'},
  ]});
  const availabilityTitle=()=>app.store.getPlan().items.find(row=>row.id===timeId).title;
  const updateNote=title=>page.request.post(url+'/api/plan',{data:{
    items:app.store.getPlan().items.map(row=>row.id===noteId?{...row,title}:row),
  }});
  browser=await chromium.launch();
  const page=await browser.newPage({viewport:{width:1390,height:860}});
  const errors=[], writes=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.on('request',request=>{if(request.url()===url+'/api/plan'&&request.method()==='POST')writes.push(request.postDataJSON());});
  await page.goto(url);
  await page.locator('#plan-nav').click();
  await page.locator('[data-plan-view=outline][aria-pressed=true]').waitFor();
  await page.locator('#edit-plan').click();
  const form=page.locator('#plan-form');
  const notes=form.locator('[data-draft-id="'+noteId+'"]'), availability=form.locator('[data-draft-id="'+timeId+'"]');
  await notes.locator('> summary').click();await notes.locator('[name=title]').fill('先用树状图说明**条件概率**，再把方法用回作业。');
  await availability.locator('> summary').click();await availability.locator('[name=title]').fill('周四晚 35 分钟');
  await form.locator('[data-draft-id=before] > summary').click();
  await form.locator('[data-draft-id=before] [name=title]').fill('画出两次抽球的树状图');
  await form.locator('[data-draft-add]').click();
  const row=form.locator('[data-draft-id]').last();
  await row.locator('[name=title]').fill('解释观察信息前后的概率变化');
  await row.locator('.task-extra summary').click();
  await row.locator('[name=parentId]').selectOption('review');
  await form.locator('[type=submit]').click();
  await page.locator('#modal').waitFor({state:'hidden'});
  const stored=app.store.getPlan();
  assert.equal(writes.length,1);
  assert.equal(writes[0].items.length,5);
  assert.equal(stored.items.at(-1).parentId,'review');
  assert.equal(stored.items[1].title,'画出两次抽球的树状图');
  assert.equal(availabilityTitle(),'周四晚 35 分钟');
  for(const field of ['notes','availableTime','reason'])assert(!Object.hasOwn(stored,field));
  assert.equal(await page.locator('.outline-title strong').innerText(),'条件概率');
  assert.deepEqual((await (await page.request.get(url+'/api/plan')).json()).items.at(-1),stored.items.at(-1));
  await assert.rejects(readFile(path.join(dir,'data','PLAN.md')),{code:'ENOENT'});
  // A lost response can be retried even after another writer has changed the plan.
  await app.store.updatePlan({items:[{id:timeId,title:'可用时间：两段自由时间'}]},{mergeItems:true});
  const replay=await page.request.post(url+'/api/plan',{data:writes[0]});
  assert.equal(replay.status(),200);
  assert.equal(availabilityTitle(),'可用时间：两段自由时间');
  await page.reload();
  await page.locator('#edit-plan').click();
  await notes.locator('> summary').click();
  await notes.locator('[name=title]').fill('为下一次讨论保留结论。');
  await app.store.updatePlan({items:[{id:noteId,title:'班主任刚补充的依据。'},{title:'预习随机变量'}]},{mergeItems:true});
  await form.locator('[type=submit]').click();
  await form.locator('.plan-conflict').waitFor();
  assert.match(await form.locator('.plan-conflict').innerText(),/班主任刚补充的依据/);
  assert.equal(await notes.locator('[name=title]').inputValue(),'为下一次讨论保留结论。');
  assert.equal(await form.locator('[data-draft-id]').count(),6);
  await notes.locator('[name=title]').fill('为下一次讨论保留结论，结合班主任刚补充的依据。');
  await form.locator('[type=submit]').click();
  await page.locator('#modal').waitFor({state:'hidden'});
  const exported=await (await page.request.get(url+'/api/plan')).json();
  assert.ok(exported.items.some(item=>item.title==='为下一次讨论保留结论，结合班主任刚补充的依据。'));
  assert.ok(exported.items.some(item=>item.title==='预习随机变量'));
  await page.locator('.plan-document [data-edit-task=before]').click();
  const single=page.locator('#task-form');
  await single.locator('[name=title]').fill('写出两次抽样的条件');
  await app.store.updatePlan({items:[{id:'before',dueDate:'2026-11-26'}]},{mergeItems:true});
  await single.locator('[type=submit]').click();
  await form.locator('.plan-conflict').waitFor();
  assert.equal(await form.locator('[data-draft-id=before] [name=title]').inputValue(),'写出两次抽样的条件');
  assert.equal(await form.locator('[data-draft-id=before] [name=dueDate]').inputValue(),'2026-11-26');
  await form.locator('[type=submit]').click();
  await page.locator('#modal').waitFor({state:'hidden'});
  const reconciled=app.store.getPlan().items.find(t=>t.id==='before');
  assert.equal(reconciled.dueDate,'2026-11-26');
  assert.equal(reconciled.title,'写出两次抽样的条件');
  await page.screenshot({path:path.join(dir,'desktop.png')});
  await page.setViewportSize({width:390,height:844});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.screenshot({path:path.join(dir,'mobile.png')});
  await page.locator('#edit-plan').click();
  assert.ok(await form.evaluate(e=>e.scrollWidth<=e.clientWidth));
  await form.locator('[data-close-modal]').click();
  await page.setViewportSize({width:1390,height:860});
  await page.locator('[data-plan-fold=review]').click();
  assert.equal(await page.locator('.outline-list [data-edit-task=before]').count(),0);
  await page.locator('[data-outline-id=review] .outline-options summary').click();
  await page.locator('[data-parent-task=review]').click();
  const entry=page.getByRole('textbox',{name:'新安排'});
  await entry.fill('寒假找一份年报读应收账款附注');
  await entry.evaluate(el=>{el.testIdentity='writing';el.setSelectionRange(2,2);});
  const update=await updateNote('班主任已补充阅读起点。');
  assert.equal(update.status(),200);
  await page.getByText('班主任已补充阅读起点。',{exact:true}).waitFor();
  assert.deepEqual(await entry.evaluate(el=>[el===document.activeElement,el.testIdentity,el.selectionStart,el.value]),[true,'writing',2,'寒假找一份年报读应收账款附注']);
  await entry.press('Enter');
  await entry.waitFor({state:'hidden'});
  const newItem=app.store.getPlan().items.find(t=>t.title.includes('年报'));
  assert.equal(newItem.parentId,'review');assert.ok(!newItem.dueDate&&!newItem.scheduledDate);
  const added=page.locator('[data-outline-id="'+newItem.id+'"]');
  await added.locator('.outline-options summary').click();
  await added.getByRole('button',{name:'向上移一项'}).focus();
  await updateNote('异地保持菜单位置。');
  await page.getByText('异地保持菜单位置。',{exact:true}).waitFor();
  assert.ok(await added.locator('.outline-options').evaluate(el=>el.open&&el.contains(document.activeElement)));
  await added.getByRole('button',{name:'向上移一项'}).click();
  await page.waitForFunction(id=>document.activeElement?.dataset.editTask===id,newItem.id);
  assert.equal(app.store.getPlan().items.filter(t=>t.parentId==='review')[1].id,newItem.id);
  await page.locator('#edit-plan').click();
  assert.equal(await form.locator('.plan-editor-notes,[name=notes],[name=availableTime],[name=reason]').count(),0);
  await form.locator('[data-close-modal]').click();
  const {course:accounting}=(await (await page.request.post(url+'/api/courses',{data:{name:'财务会计'}})).json());
  const semester=[
    {id:'finance',title:'准备一月的财务会计期末考试',courseId:accounting.id,dateLabel:'2027 年 1 月'},
    {id:'balances',title:'试做一张完整的资产负债表',parentId:'finance',dueDate:'2027-01-12'},
    {id:'stats',title:'用两种方法解释条件概率',courseId:course.id,parentId:'finance',dueDate:'2027-01-12'},
  ];
  await app.store.updatePlan({items:semester},{mergeItems:true});
  await page.reload();
  const filter=page.getByRole('combobox',{name:'按课程筛选'}), listView=page.getByRole('button',{name:'清单',exact:true});
  await filter.selectOption('course:'+accounting.id);
  assert.deepEqual(await page.locator('[data-outline-id]').evaluateAll(nodes=>nodes.map(n=>n.dataset.outlineId)),['finance','balances']);
  await page.getByRole('button',{name:'添加安排'}).click();await entry.fill('寒假回读手写分录');
  await filter.selectOption('course:'+course.id);
  assert.equal(await page.locator('[data-outline-id=finance]').count(),0);
  await page.locator('[data-outline-id=stats]').waitFor();
  await page.getByRole('button',{name:'添加安排'}).click();
  assert.equal(await entry.inputValue(),'');
  await entry.fill('继续复习模拟题');await entry.press('Enter');await entry.waitFor({state:'hidden'});
  assert.equal(app.store.getPlan().items.find(t=>t.title==='继续复习模拟题').courseId,course.id);
  await filter.selectOption('course:'+accounting.id);
  await page.getByRole('button',{name:'添加安排'}).click();assert.equal(await entry.inputValue(),'寒假回读手写分录');
  await entry.press('Enter');await entry.waitFor({state:'hidden'});
  await page.getByRole('button',{name:'日历',exact:true}).click();
  await page.locator('.cal-jump summary').click();await page.getByLabel('跳到日期').fill('2027-01-12');await page.getByRole('button',{name:'前往'}).click();
  await page.locator('[data-cal-day="2027-01-12"]').click();
  assert.equal(await page.locator('.cal-agenda [data-edit-task=balances]').count(),1);
  assert.equal(await page.locator('.cal-agenda [data-edit-task=stats]').count(),0);
  await filter.selectOption('');assert.equal(await page.locator('.cal-agenda [data-edit-task]').count(),2);
  await filter.selectOption('course:'+accounting.id);await page.locator('[data-add-task]').click();
  assert.equal(await page.locator('#task-form [name=courseId]').inputValue(),accounting.id);
  await page.locator('#task-form [data-close-modal]').click();
  await page.locator('.cal-agenda [data-edit-task=balances]').click();
  assert.equal(await page.locator('#task-form [name=title]').inputValue(),'试做一张完整的资产负债表');
  await page.locator('#task-form [data-close-modal]').click();
  assert.equal(await listView.getAttribute('aria-pressed'),'false');
  await listView.click();
  await filter.selectOption('');await page.screenshot({path:path.join(dir,'semester.png')});

  // A multi-semester plan must not mount a full list of possible parents for each closed row.
  await app.store.updatePlan({items:Array.from({length:450},(_,i)=>({title:'各周读书安排 '+i,courseId:accounting.id}))},{mergeItems:true});
  await page.reload();await page.locator('#edit-plan').click();
  assert.ok(await form.locator('.plan-draft-item').count()>450);
  assert.equal(await form.locator('[name=parentId]').count(),0);
  await form.locator('.plan-draft-item').last().locator('> summary').click();
  const lastTitle=form.locator('.plan-draft-item').last().locator('[name=title]');
  await lastTitle.fill('整理最后一周读书笔记');
  assert.equal(await form.locator('[name=parentId]').count(),1);
  await form.locator('[type=submit]').click();await page.locator('#modal').waitFor({state:'hidden'});
  assert.equal(app.store.getPlan().items.at(-1).title,'整理最后一周读书笔记');
  assert.deepEqual(errors,[]);
  console.log('安排清单、收起展开、增补与移动、刷新保留输入和菜单、按科筛选与课程继承、跨年日历、分科输入草稿、450 项批量编辑、结构化读回、并发恢复和窄屏布局通过。',dir);
} finally {
  await browser?.close();
  await app.close();
}
