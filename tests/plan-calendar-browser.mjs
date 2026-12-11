import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
import {createApp} from '../server/app.mjs';

const root=process.cwd(), dir=path.join(root,'test-results','plan-calendar-'+Date.now());
await fs.mkdir(dir,{recursive:true});
process.env.PLAYWRIGHT_BROWSERS_PATH=path.join(root,'.tools/browsers');
const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
let app=await createApp({port:0,dataDir:path.join(dir,'data'),mock:true});
const browser=await chromium.launch();
try {
  const base=await app.listen();
  const {course}=await app.store.createCourse({name:'财务会计'});
  await app.store.updatePlan({items:[
    {id:'annual',title:'自己读懂一家公司的年报',dateLabel:'明年'},
    {id:'homework',title:'交赊销作业',parentId:'annual',courseId:course.id,scheduledDate:'2032-02-26',dueDate:'2032-02-27'},
    {id:'only-due',title:'二月盘点',dueDate:'2032-02-29',done:true},
    {id:'same-day',title:'读应收附注并交笔记',scheduledDate:'2032-02-29',dueDate:'2032-02-29'},
    {id:'winter',title:'寒假找一份年报',dateLabel:'寒假',parentId:'annual'},
  ]});
  const page=await browser.newPage({viewport:{width:1440,height:900}}),errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(9000);
  const calendar=page.locator('.plan-calendar');
  const agenda=calendar.getByRole('region',{name:'所选日期的安排'});
  const detail=()=>agenda.locator('time').getAttribute('datetime');
  const dateButton=key=>calendar.locator('[data-cal-day="'+key+'"]');
  async function showCalendar(){await page.locator('[data-plan-view="calendar"]').click();await calendar.waitFor();}
  async function jump(date){
    await calendar.locator('.cal-jump summary').click();
    await calendar.getByLabel('跳到日期').fill(date);
    await calendar.getByRole('button',{name:'前往'}).click();
    await calendar.locator('.cal-number').first().waitFor();
  }
  const firstState=Promise.withResolvers(),releaseState=Promise.withResolvers();
  await page.route('**/api/state?summary=1',async route=>{
    firstState.resolve();
    await releaseState.promise;
    await route.continue();
  },{times:1});
  await page.goto(base);
  await firstState.promise;
  try{
    await page.locator('#sidebar #plan-nav').click();
  }finally{releaseState.resolve();}
  await page.locator('[data-plan-fold="annual"]').waitFor();
  assert.equal(new URL(page.url()).hash,'#plan');
  assert.equal(await page.locator('#sidebar #plan-nav').getAttribute('aria-current'),'page');
  assert.equal(await page.locator('#sidebar [aria-current=page]').count(),1);
  assert.equal(await page.locator('#toast.error').isVisible(),false);
  await page.locator('[data-plan-fold="annual"]').click();
  await showCalendar();
  await jump('2032-02-26');
  assert.equal(await agenda.locator('.cal-row-meta').innerText().then(t=>t.replace(/\s+/g,'')),'计划财务会计');
  const form=page.locator('#task-form');
  const preview=calendar.locator('[data-cal-preview="2032-02-27"]');
  await preview.click();
  assert.equal(await form.locator('[name=title]').inputValue(),'交赊销作业');
  assert.equal(await form.locator('[name=dueDate]').inputValue(),'2032-02-27');
  await form.locator('[data-close-modal]').click();
  assert.ok(await preview.evaluate(el=>el===document.activeElement));
  assert.match(await agenda.locator('.cal-row-meta').innerText(),/截止/);
  assert.equal(await calendar.getByText('寒假找一份年报').count(),0);
  const homework=agenda.locator('[data-edit-task="homework"]');
  await homework.press('Enter');
  await form.locator('[name=title]').fill('提交赊销作业');
  await form.locator('[type=submit]').click();
  await page.locator('#modal').waitFor({state:'hidden'});
  await page.waitForFunction(()=>document.activeElement.matches('.cal-agenda [data-edit-task=homework]'));
  assert.equal(await homework.innerText(),'提交赊销作业');
  assert.equal(await detail(),'2032-02-27');
  await page.locator('#pinned-advisor button').click();
  await page.locator('#workspace').waitFor();
  await page.locator('#plan-nav').click();
  assert.equal(await detail(),'2032-02-27');
  await page.locator('[data-plan-view="outline"]').click();
  assert.equal(await page.locator('[data-plan-fold="annual"]').getAttribute('aria-expanded'),'false');
  await page.locator('[data-plan-fold="annual"]').click();
  assert.equal(await page.locator('.outline-title[data-edit-task=homework]').innerText(),'提交赊销作业');
  await showCalendar();
  await dateButton('2032-02-29').click();
  assert.equal(await agenda.locator('[data-edit-task]').count(),2);
  assert.match(await agenda.locator('.cal-agenda-row').filter({hasText:'读应收附注并交笔记'}).innerText(),/计划并截止/);
  const done=agenda.getByRole('checkbox',{name:'二月盘点'});
  assert.equal(await done.getAttribute('aria-checked'),'true');
  await done.press('Space');
  await agenda.getByRole('checkbox',{name:'二月盘点',checked:false}).waitFor();
  assert.ok(await done.evaluate(el=>el===document.activeElement));
  assert.equal(app.store.getPlan().items.find(t=>t.id==='only-due').done,false);
  await done.click();
  await page.getByRole('button',{name:'隐藏已完成'}).click();
  assert.equal(await done.count(),0);
  await page.getByRole('button',{name:'显示已完成'}).click();
  await agenda.getByRole('checkbox',{name:'二月盘点',checked:true}).waitFor();
  await page.screenshot({path:path.join(dir,'desktop.png')});
  await dateButton('2032-02-29').press('ArrowRight');
  assert.equal(await detail(),'2032-03-01');
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.calDay),'2032-03-01');
  await jump('2032-01-31');
  await calendar.getByRole('button',{name:'下个月'}).click();
  assert.equal(await detail(),'2032-02-29');
  await jump('2033-01-31');
  await calendar.getByRole('button',{name:'下个月'}).click();
  assert.equal(await detail(),'2033-02-28');
  await jump('2032-12-31');await calendar.getByRole('button',{name:'下个月'}).click();
  assert.match(await detail(),/^2033-01-/);
  await calendar.getByRole('button',{name:'上个月'}).click();assert.match(await detail(),/^2032-12-/);
  await calendar.getByRole('button',{name:'今天',exact:true}).click();
  assert.equal(await calendar.locator('[aria-current="date"]').getAttribute('data-cal-day'),await detail());
  await jump('2032-02-28');
  assert.ok(await agenda.getByText('这一天尚无安排。').isVisible());
  await page.getByRole('button',{name:'添加安排',exact:true}).click();
  await form.waitFor();
  assert.equal(await form.locator('[name=scheduledDate]').inputValue(),'2032-02-28');
  assert.equal(await form.locator('[name=dueDate]').inputValue(),'');
  await form.locator('[name=title]').fill('按自己的节奏读一页年报');
  await form.locator('[type=submit]').click();
  await page.locator('#modal').waitFor({state:'hidden'});
  const created=app.store.getPlan().items.find(t=>t.title==='按自己的节奏读一页年报');
  assert.equal(created.scheduledDate,'2032-02-28');assert.ok(!created.dueDate);
  assert.ok(await agenda.locator('[data-edit-task="'+created.id+'"]').isVisible());
  // A live plan change should remove the agenda row without losing a date being typed.
  await calendar.locator('.cal-jump summary').click();
  const dateInput=calendar.getByLabel('跳到日期');
  await dateInput.fill('2036-06-07');await dateInput.focus();
  const originalDateField=await dateInput.elementHandle();
  const response=await fetch(base+'/api/plan/task',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
    action:'remove',task:{id:created.id},expectedUpdatedAt:app.store.getPlan().updatedAt,
  })});
  assert.ok(response.ok,await response.text());
  await agenda.getByText('这一天尚无安排。').waitFor();
  assert.equal(await detail(),'2032-02-28');
  assert.equal(await dateInput.inputValue(),'2036-06-07');
  assert.ok(await originalDateField.evaluate(input=>document.activeElement===input));
  await dateInput.press('Escape');
  for(const width of [390,320]){
    await page.setViewportSize({width,height:844});
    await dateButton('2032-02-29').click();
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    assert.ok(await calendar.evaluate(el=>el.scrollWidth<=el.clientWidth));
    assert.match(await agenda.innerText(),/读应收附注并交笔记/);
    assert.equal(await calendar.locator('.cal-preview:visible').count(),0);
    await agenda.getByRole('button',{name:'读应收附注并交笔记'}).click();
    assert.equal(await form.locator('[name=scheduledDate]').inputValue(),'2032-02-29');
    await form.locator('[data-close-modal]').click();
    await page.screenshot({path:path.join(dir,'phone-'+width+'.png')});
  }
  const phone=await browser.newPage({viewport:{width:360,height:740},isMobile:true,hasTouch:true});
  phone.on('pageerror',e=>errors.push(e.message));
  await phone.goto(base);
  await phone.locator('#menu-toggle').tap();
  await phone.locator('#files-nav').tap();
  const phoneLocation=phone.getByRole('navigation',{name:'资料位置'});
  await phone.locator('[data-space-document="agreement"]').waitFor();
  assert.equal(await phoneLocation.locator('[aria-pressed=true]').getAttribute('data-lib-scope'),'advisor');
  await phoneLocation.locator('[data-lib-scope="'+course.id+'"]').click();
  await phone.locator('[data-lib-document="AGENTS.md"]').waitFor();
  await phone.goBack();
  await phone.locator('[data-space-document="agreement"]').waitFor();
  assert.equal(await phoneLocation.locator('[aria-pressed=true]').getAttribute('data-lib-scope'),'advisor');
  assert.equal(await phone.locator('#files-nav').getAttribute('aria-current'),'page');
  await phone.locator('#menu-toggle').tap();
  await phone.locator('#plan-nav').tap();
  await phone.locator('[data-plan-view=calendar]').tap();
  await phone.locator('.cal-jump summary').tap();await phone.getByLabel('跳到日期').fill('2032-02-29');
  await phone.getByRole('button',{name:'前往'}).tap();
  await phone.locator('.cal-agenda [data-edit-task=only-due]').tap();
  await phone.locator('#task-form [name=dueDate]').fill('2032-02-28');
  await phone.getByRole('button',{name:'保存安排'}).tap();
  await phone.waitForFunction(()=>document.activeElement.dataset.calDay==='2032-02-29');
  assert.equal(await phone.locator('.cal-agenda [data-edit-task=only-due]').count(),0);
  await phone.locator('[data-cal-day="2032-02-28"]').tap();
  await phone.locator('.cal-agenda [data-edit-task=only-due]').waitFor();
  await phone.close();

  await page.setViewportSize({width:1440,height:900});
  const filter=page.getByRole('combobox',{name:'按课程筛选'});
  await jump('2032-02-27');
  await page.getByRole('button',{name:'隐藏已完成'}).click();
  await filter.selectOption('course:'+course.id);
  async function checkSavedView(){
    await calendar.waitFor();
    assert.equal(await detail(),'2032-02-27');
    assert.equal(await filter.inputValue(),'course:'+course.id);
    assert.equal(await agenda.locator('[data-edit-task=homework]').innerText(),'提交赊销作业');
  }
  // The calendar is its own destination. Advisor documents live alongside course files.
  const planNav=page.locator('#sidebar #plan-nav'), filesNav=page.locator('#sidebar #files-nav');
  assert.equal(await page.locator('#sidebar').getByRole('button',{name:'班主任空间',exact:true}).count(),0);
  const planFile=page.locator('[data-space-document="plan"]');
  async function checkDestination(active,hash){
    await page.waitForURL(url=>url.hash===hash);
    assert.equal(await active.getAttribute('aria-current'),'page');
    assert.equal(await page.locator('#sidebar [aria-current="page"]').count(),1);
  }
  await filesNav.click();
  await planFile.waitFor();
  await checkDestination(filesNav,'#files/advisor');
  assert.equal(await calendar.count(),0);
  await page.goBack();
  await checkSavedView();
  await checkDestination(planNav,'#plan');
  await page.goForward();
  await planFile.waitFor();
  await page.reload();
  await planFile.waitFor();
  await checkDestination(filesNav,'#files/advisor');
  await planNav.click();
  await checkSavedView();
  await page.reload();
  await checkSavedView();
  await checkDestination(planNav,'#plan');
  // The two servers use the same origin and browser profile, just like a local space switch.
  async function switchTestSpace(folder){
    await page.goto('about:blank');
    await app.close();
    app=await createApp({port:Number(new URL(base).port),dataDir:path.join(dir,folder),mock:true});
    await app.listen();await page.goto(base+'/#plan');
  }
  await switchTestSpace('other-space');
  await page.locator('[data-plan-view=outline][aria-pressed=true]').waitFor();
  assert.equal(await filter.inputValue(),'');
  await showCalendar();
  assert.equal(await detail(),await calendar.locator('[aria-current=date]').getAttribute('data-cal-day'));
  await jump('2040-04-04');await filter.selectOption('unassigned');
  await switchTestSpace('data');await checkSavedView();
  await filter.selectOption('');
  assert.ok(await page.getByRole('button',{name:'显示已完成'}).isVisible());
  assert.deepEqual(errors,[]);
  console.log('首屏加载时直达独立学习安排、与资料库中的班主任文档往返、手机资料位置切换和唯一导航高亮，以及清单与日历编辑、窄屏触控改期和同端口工作区 A→B→A 刷新恢复通过。',dir);
} finally { await browser.close();await app.close(); }
