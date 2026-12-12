import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
import {createApp} from '../server/app.mjs';

const output = path.resolve('test-results', 'composer-model-' + Date.now());
await fs.mkdir(output, {recursive:true});
process.env.PLAYWRIGHT_BROWSERS_PATH = path.resolve('.tools/browsers');
const {chromium} = createRequire(import.meta.url)('../.tools/node_modules/playwright');
const app = await createApp({dataDir:path.join(output, 'workspace'), port:0, mock:true});
let browser;
try {
  const {course, teacher} = await app.store.createCourse({name:'概率统计'});
  const second = await app.store.addCourseTeacher(course.id, {name:'作业老师'});
  const group = await app.store.createGroup(course.id, {name:'习题讨论', teacherIds:[teacher.id,second.id]});
  const url = await app.listen();
  browser = await chromium.launch();
  const page = await browser.newPage({viewport:{width:1360,height:820}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(8000);
  await page.goto(url);
  const input = page.locator('#message-input');
  const trigger = page.locator('#composer-model-button');
  const panel = page.getByRole('dialog', {name:'对话模型'});
  const select = panel.locator('[data-model-options]');
  const currentEffort = async () => panel.locator('input:checked').inputValue();
  const waitReady = async () => page.waitForFunction(() => !document.querySelector('#composer-model-button [data-model-effort]').hidden);
  const waitPatch = id => page.waitForResponse(res => decodeURI(res.url()).endsWith('/teachers/' + id + '/model') && res.request().method() === 'PATCH');
  await waitReady();
  await input.fill('下周安排想留一个下午给课后习题');
  await trigger.focus(); await trigger.press('Enter');
  assert.equal(await select.evaluate(el => el.contains(document.activeElement)), true);
  assert.equal(await currentEffort(), 'max');
  const options = await select.locator('button').evaluateAll(items => items.map(item => item.dataset.modelOption));
  assert.ok(options.includes('deepseek-flash'));
  assert.ok(options.includes('deepseek-v4-pro'));
  assert.match(await select.locator('[data-model-option=deepseek-flash]').textContent(),/读图.黑板.*深度思考/);
  assert.equal(await panel.locator('select').count(),0);
  const advisorPatch = waitPatch('advisor');
  await panel.locator('input[value="max"]').focus(); await page.keyboard.press('ArrowLeft');
  assert.equal((await advisorPatch).status(), 200);
  const advisorEffort = await currentEffort();
  assert.notEqual(advisorEffort, 'max');
  await page.keyboard.press('Escape');
  assert.equal(await panel.isVisible(), false);
  assert.equal(await trigger.evaluate(el => el === document.activeElement), true);
  assert.equal(await input.inputValue(), '下周安排想留一个下午给课后习题');

  await page.locator('#active-tutors [data-teacher="'+teacher.id+'"]').click();
  await page.getByRole('heading',{name:teacher.name,exact:true}).waitFor();
  await waitReady();
  await input.fill('请把换元公式重新推一遍');
  await trigger.click();
  assert.equal(await currentEffort(), 'max');
  const teacherPatch = waitPatch(teacher.id);
  await select.locator('[data-model-option=deepseek-v4-pro]').click();
  const savedTeacher = await teacherPatch;
  assert.equal(savedTeacher.status(),200);
  const teacherConfig = await savedTeacher.json();
  assert.ok(teacherConfig.modelRevision);
  assert.equal(savedTeacher.request().postDataJSON().modelRevision,teacherConfig.modelRevision);
  assert.equal(await currentEffort(), 'max');
  await page.locator('#composer-context').getByText('文字模型将读取板书文字与教具参数').waitFor();
  await page.screenshot({path:path.join(output,'desktop.png')});
  await panel.getByRole('button',{name:'关闭模型选择'}).click();
  await page.reload();
  await waitReady();
  assert.match(await trigger.innerText(), /Pro/i);
  assert.equal(await input.inputValue(), '请把换元公式重新推一遍');

  await page.locator('#pinned-advisor button').click();
  await page.locator('#pinned-advisor [aria-current=page]').waitFor();
  await waitReady(); await trigger.click();
  assert.equal(await currentEffort(),advisorEffort);
  assert.equal(await select.locator('[aria-pressed=true]').getAttribute('data-model-option'),'deepseek-flash');
  assert.equal(await input.inputValue(), '下周安排想留一个下午给课后习题');
  await page.keyboard.press('Escape');
  await page.goto(url + '/#chat/' + group.id);
  await page.getByRole('heading',{name:'习题讨论',exact:true}).waitFor();
  await waitReady(); await trigger.click();
  assert.equal(await currentEffort(), 'max');
  const release = Promise.withResolvers();
  const saving = Promise.withResolvers();
  await page.route('**/teachers/'+group.id+'/model', async route => {
    if (route.request().method() === 'PATCH') {saving.resolve(); await release.promise;}
    await route.continue();
  });
  await panel.locator('input[value="high"] + span').click();
  await saving.promise;
  await input.fill('一起核对这个判断');
  let sent = false;
  const posted = page.waitForRequest(request => {
    if (request.method() !== 'POST' || !request.url().endsWith('/api/messages')) return false;
    sent = true;
    return true;
  });
  await input.press('Enter');
  assert.equal(sent, false);
  release.resolve();
  const body = (await posted).postDataJSON();
  assert.deepEqual(body.modelSelection,{model:'deepseek-flash',effort:'high'});
  assert.ok(body.connectionId);
  assert.equal(body.modelRevision,teacherConfig.modelRevision);
  assert.equal(body.teacherId,group.id);
  await page.locator('.message.assistant .message-model').first().waitFor();
  await page.waitForFunction(() => !document.querySelector('#message-input').disabled);

  // A second tab may change connections before this draft is sent.
  await input.fill('还想保留的草稿');
  await page.route('**/api/messages', route => route.fulfill({
    status:409, contentType:'application/json', body:JSON.stringify({code:'MODEL_CONNECTION_CHANGED',error:'模型连接已变更，请重新选择模型。'}),
  }), {times:1});
  await input.press('Enter');
  await page.locator('#toast').getByText(/连接已变更/).waitFor();
  assert.equal(await input.inputValue(), '还想保留的草稿');

  for (const width of [320,390]) {
    await page.setViewportSize({width,height:720});
    await trigger.click();
    const bounds = await panel.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.y >= 0 && bounds.x+bounds.width <= width);
    for (const selector of ['#attach-button','#voice-button','#composer-model-button','#send-button']) {
      const box = await page.locator(selector).boundingBox();
      assert.ok(box && box.width > 20 && box.x >= 0 && box.x+box.width <= width, selector);
    }
    if (width === 390) await page.screenshot({path:path.join(output,'mobile.png')});
    await panel.getByRole('button',{name:'关闭模型选择'}).click();
  }
  assert.deepEqual(errors,[]);
  console.log(output);
} finally {
  await browser?.close();
  await app.close();
}
