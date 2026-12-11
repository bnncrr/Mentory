import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createApp } from '../server/app.mjs';

const root = path.resolve('.');
const outputRoot = path.join(root, 'test-results');
await fs.mkdir(outputRoot, { recursive: true });
const output = await fs.mkdtemp(path.join(outputRoot, 'scheduled-tasks-'));
process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(root, '.tools/browsers');
delete process.env.MENTORY_API_KEY;
delete process.env.MINDALONG_API_KEY;
const { chromium } = createRequire(import.meta.url)('../.tools/node_modules/playwright');
const zone = 'Asia/Shanghai';
const browser = await chromium.launch();
let app, base;
const errors = [];
try {
  app = await createApp({ port: 0, keyFile: '', baseUrl: 'https://api.deepseek.com', dataDir: path.join(output, 'unconnected') });
  base = await app.listen();
  const mobile = await browser.newPage({ viewport: { width: 390, height: 820 }, timezoneId: zone });
  mobile.on('pageerror', error => errors.push(error.message));
  await mobile.goto(base);
  await mobile.locator('#pinned-advisor [aria-current=page]').waitFor({ state: 'attached' });
  await mobile.getByRole('button', { name: '添加附件或引用' }).click();
  await mobile.getByRole('option', { name: /定时任务/ }).click();
  await mobile.getByRole('status').getByText('连接模型后就可以设置定时任务。').waitFor();
  await mobile.getByRole('button', { name: '设置模型连接' }).click();
  await mobile.locator('#settings-form').waitFor();
  await mobile.close();
  await app.close();

  // The allowed local model endpoint needs no key. Times are set far enough
  // ahead that this settings test requires no requests to the model itself.
  app = await createApp({ port: 0, keyFile: '', baseUrl: 'http://127.0.0.1:9', dataDir: path.join(output, 'configured') });
  base = await app.listen();
  const { course, teacher } = await app.store.createCourse({ name: '合成统计课堂' });
  const second = await app.store.addCourseTeacher(course.id, { name: '教材老师' });
  const group = await app.store.createGroup(course.id, { name: '公开复习群', teacherIds: [teacher.id, second.id] });
  const desktop = await browser.newPage({ viewport: { width: 1280, height: 800 }, timezoneId: zone, locale: 'en-GB' });
  desktop.on('pageerror', error => errors.push(error.message));
  await desktop.goto(base);
  const groupRow = desktop.locator('[data-teacher="' + group.id + '"]');
  await groupRow.waitFor({ state: 'attached' });
  if (!await groupRow.isVisible()) await desktop.locator('[data-space="' + course.id + '"]').click();
  await groupRow.click();
  await desktop.locator('#header-title').getByText(group.name).waitFor();
  const draft = desktop.locator('#message-input');
  await draft.fill('/scheduled-task\n我的群聊草稿');
  await draft.evaluate(el => el.setSelectionRange('/scheduled-task'.length, '/scheduled-task'.length));
  await draft.dispatchEvent('input');
  await desktop.getByRole('option', { name: /定时任务/ }).waitFor();
  await draft.press('Enter');
  await desktop.getByText('这间会话没有定时任务。', { exact: true }).waitFor();
  assert.equal(await draft.inputValue(), '\n我的群聊草稿');
  assert.equal(app.store.getMessages(group.id).length, 0);
  const target = desktop.getByLabel('交付到');
  assert.equal(await target.inputValue(), group.id);
  assert.match(await target.locator('option:checked').textContent(), /合成统计课堂.*公开复习群/);
  const form = desktop.locator('#scheduled-task-form');
  async function make(title, method, fields) {
    await desktop.getByText('添加定时任务', { exact: true }).click();
    await form.getByLabel('任务名称').fill(title);
    await form.getByLabel('让老师做什么').fill('合成试验，只核对此会话的公开材料。');
    await form.getByLabel('何时执行').selectOption(method);
    await fields();
    await form.getByRole('button', { name: '保存定时任务' }).click();
    await desktop.getByText(title, { exact: true }).waitFor();
  }
  const timestamp = new Date(Math.ceil((Date.now() + 10 * 60000) / 60000) * 60000).toISOString();
  const local = await desktop.evaluate(iso => {
    const date = new Date(iso);
    return new Date(date.valueOf() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  }, timestamp);
  await make('一次性群任务', 'at', () => form.getByLabel('日期与时间').fill(local));
  await make('每周复习群任务', 'weekly', async () => {
    await form.getByLabel('时间', { exact:true }).fill('20:25');
    await form.getByLabel('一', {exact:true}).check();
    await form.getByLabel('三', {exact:true}).check();
  });
  const native = await (await fetch(base + '/api/scheduled-tasks?teacherId=' + encodeURIComponent(group.id))).json();
  assert.equal(native.tasks.find(task => task.kind === 'at').scheduledAt, timestamp);
  const weekly = native.tasks.find(task => task.kind === 'weekly');
  assert.equal(weekly.timeZone, zone);
  assert.deepEqual(weekly.weekdays, [1, 3]);
  assert.equal(app.store.getPlan().items.length, 0);
  await desktop.screenshot({ path: path.join(output, 'settings.png') });
  await target.selectOption(teacher.id);
  await desktop.getByText('这间会话没有定时任务。', { exact: true }).waitFor();
  await target.selectOption(group.id);
  await desktop.getByText('每周复习群任务', { exact: true }).waitFor();
  await desktop.getByRole('button', { name: '删除一次性群任务' }).click();
  await desktop.getByText('定时任务已删除。', { exact: true }).waitFor();
  assert.equal(await desktop.getByText('一次性群任务', { exact: true }).count(), 0);
  assert.deepEqual(errors, []);
  console.log('✓ 定时任务设置：无模型时的入口、群会话、浏览器时区、一次性与每周任务、切换和删除。', output);
} finally {
  await browser.close();
  await app?.close();
}
