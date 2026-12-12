import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
import {createApp} from '../server/app.mjs';
import {prepareClassroomArtifact} from '../server/classroom-artifact.mjs';
import {seedVideo} from './fixtures/classroom-portable.mjs';
import {productClassroom} from './fixtures/classroom-product.mjs';

const proof = path.resolve('test-results', 'compact-video-button-2026-12-03');
await mkdir(proof, {recursive:true});
const output = await mkdtemp(path.join(proof, 'browser-'));
process.env.PLAYWRIGHT_BROWSERS_PATH = path.resolve('.tools/browsers');
const playwright = createRequire(import.meta.url)('../.tools/node_modules/playwright');
const app = await createApp({
  port:0, dataDir:path.join(output, 'workspace'), mock:true, keyFile:'', previousPort:0,
});
const metrics = [];
const engines = process.argv.slice(2);
const useEngines = engines.length ? engines : ['chromium', 'firefox'];
const longModel = '跨学科推理模型 DeepReasonerUltraExperimental20261202 · 长模型名称完整显示';

async function measure(page, scene) {
  const info = await page.locator('.composer-tools').evaluate(toolbar => {
    const box = node => node.getBoundingClientRect().toJSON();
    const controls = [...toolbar.querySelectorAll('button')].filter(node => !node.hidden).map(node => ({
      id:node.id, ...box(node), icon:box(node.querySelector('svg')).width,
    }));
    const name = toolbar.querySelector('[data-model-name]');
    const words = new Range();
    words.selectNodeContents(name);
    const access = toolbar.querySelector('#composer-access-button');
    const video = toolbar.querySelector('#prepare-course-video');
    const videoCopy = video.querySelector('span');
    return {
      viewport:innerWidth, coarse:matchMedia('(pointer:coarse)').matches,
      chat:box(document.querySelector('#chat-panel')).width, toolbar:box(toolbar), controls,
      pageOverflow:document.documentElement.scrollWidth - document.documentElement.clientWidth,
      toolbarOverflow:toolbar.scrollWidth - toolbar.clientWidth,
      modelName:name.textContent, modelText:[...words.getClientRects()].map(rect => rect.toJSON()),
      accessCopyClip:getComputedStyle(access.firstElementChild).clipPath,
      accessDecorations:['::before', '::after'].map(part => getComputedStyle(access, part).content),
      videoCopy:videoCopy.textContent,
      videoCopyWidth:box(videoCopy).width,
      videoCopyDisplay:getComputedStyle(videoCopy).display,
      videoCopyClip:getComputedStyle(videoCopy).clipPath,
      videoLabel:video.getAttribute('aria-label'),
      videoTitle:video.getAttribute('title'),
      sendDisc:parseFloat(getComputedStyle(toolbar.querySelector('#send-button'), '::before').width),
    };
  });
  const {toolbar, controls, coarse} = info;
  const model = controls.find(button => button.id === 'composer-model-button');
  const access = controls.find(button => button.id === 'composer-access-button');
  const send = controls.find(button => button.id === 'send-button');
  const [attach, voice, video] = controls.filter(button => ![model, access, send].includes(button));
  const actions = [attach, access, voice, video].filter(Boolean);
  const center = rect => (rect.top + rect.bottom) / 2;
  const equal = (a, b) => assert.ok(Math.abs(a - b) < 0.51, scene + ': ' + a + ' ≠ ' + b);
  const size = coarse ? 44 : 36;
  for (const [index, a] of controls.entries()) {
    assert.ok(a.left >= toolbar.left - .5 && a.right <= toolbar.right + .5, scene + ': ' + a.id);
    for (const b of controls.slice(index + 1)) {
      assert.ok(a.right <= b.left + .5 || b.right <= a.left + .5 ||
        a.bottom <= b.top + .5 || b.bottom <= a.top + .5, scene + ': ' + a.id + ' / ' + b.id);
    }
    equal(a.icon, a === model ? 12 : a === access ? 16 : 18);
    if (a !== model) equal(a.height, size);
  }
  equal(access.width, size);
  assert.equal(info.accessCopyClip, 'inset(50%)');
  assert.deepEqual(info.accessDecorations, ['none', 'none']);
  assert.ok(info.pageOverflow <= 0, scene + ': page overflow ' + info.pageOverflow);
  assert.ok(info.toolbarOverflow <= 0, scene + ': toolbar overflow ' + info.toolbarOverflow);
  if (video) {
    assert.equal(info.videoCopy, '视频课堂');
    assert.equal(info.videoLabel, '视频课堂');
    assert.equal(info.videoTitle, '视频课堂');
    if (info.viewport <= 560) {
      assert.equal(info.videoCopyDisplay, 'none');
      assert.equal(info.videoCopyWidth, 0);
      equal(video.width, 36);
    } else {
      assert.notEqual(info.videoCopyDisplay, 'none');
      assert.equal(info.videoCopyClip, 'none');
      assert.ok(info.videoCopyWidth >= 48 && video.width > info.videoCopyWidth + 18);
    }
  }
  equal(send.width, size);
  equal(info.sendDisc, coarse ? 36 : 32);
  equal(center(model), center(send));
  equal(send.right, toolbar.right);
  assert.ok(model.width >= 108, scene + ': model width ' + model.width);
  for (const line of info.modelText) {
    assert.ok(line.left >= model.left && line.right <= model.right &&
      line.top >= model.top && line.bottom <= model.bottom, scene + ': clipped model text');
  }
  const compact = (info.viewport >= 1200 && !coarse || info.viewport <= 560) && toolbar.width >= 338;
  const rows = toolbar.width < (video && info.viewport > 560 ? 384 : 338) ? 2 : 1;
  for (const [index, action] of actions.entries()) {
    equal(center(action), center(actions[0]));
    if (index) equal(action.left - actions[index - 1].right, compact ? 0 : 4);
    if (rows === 1) equal(center(action), center(model));
    else assert.ok(action.bottom + 7.5 <= Math.min(model.top, send.top), scene + ': split row');
  }
  if (rows === 1) assert.ok(model.left - actions.at(-1).right >= (compact ? 0 : 7.5));
  equal(send.left - model.right, compact ? 4 : 8);
  return {...info, rows};
}

async function focusId(page) {
  return page.evaluate(() => document.activeElement.id);
}

async function permissionPlacement(page, info, expectedEdge) {
  const panel = page.locator('#composer-access-panel');
  const bounds = await panel.boundingBox();
  const composer = await page.locator('#composer').boundingBox();
  const draft = await page.locator('#message-input').boundingBox();
  const anchor = await page.locator('#composer-access-button').boundingBox();
  const viewport = page.viewportSize();
  const gap = anchor.y - bounds.y - bounds.height;
  const xDelta = expectedEdge === 'left' ? bounds.x - anchor.x : bounds.x + bounds.width - anchor.x - anchor.width;
  assert.ok(gap >= 4 && gap <= 6, JSON.stringify({gap, bounds, anchor}));
  assert.ok(Math.abs(xDelta) < .51, JSON.stringify({xDelta, bounds, anchor}));
  assert.ok(bounds.x >= -.01 && bounds.y >= -.01 &&
    bounds.x + bounds.width <= viewport.width + .01 && bounds.y + bounds.height <= viewport.height + .01,
  JSON.stringify({bounds, viewport}));
  if (info.viewport <= 390) assert.ok(bounds.width <= info.chat - 24);
  const scrollRoom = await panel.evaluate(node => node.scrollHeight - node.clientHeight);
  return {bounds, composer, draft, anchor, gap, xDelta, expectedEdge, scrollRoom};
}

async function checkPlacementFallbacks(page, info, trigger) {
  const placements = [];
  for (const [edge, constrained, location] of [
    ['right', false, 'bottom:24px;right:12px'],
    ['left', true, 'top:76px;left:36px'],
    ['right', true, 'top:76px;right:12px'],
  ]) {
    const style = await page.addStyleTag({content:`#composer-access-button:not([hidden]) {position:fixed; inset:auto;${location};}`});
    try {
      await trigger.press('Enter');
      const placement = await permissionPlacement(page, info, edge);
      assert.equal(placement.scrollRoom > 0, constrained, JSON.stringify(placement));
      if (edge === 'right') assert.ok(placement.anchor.x + placement.bounds.width > info.viewport);
      placements.push(placement);
      await page.keyboard.press('Escape');
    } finally {
      await style.evaluate(node => node.remove());
    }
  }
  return placements;
}

async function permissions(page, info, screenshot, exerciseSave) {
  const trigger = page.locator('#composer-access-button');
  const panel = page.locator('#composer-access-panel');
  const icon = name => trigger.locator('[data-access-icon="' + name + '"]');
  const initial = {label:await trigger.getAttribute('aria-label'), title:await trigger.getAttribute('title')};
  assert.match(initial.label, /^权限 · 本机用户权限$/);
  assert.match(initial.title, /读写本机文件/);
  assert.equal(await trigger.getAttribute('aria-controls'), 'composer-access-panel');
  assert.equal(await trigger.getAttribute('data-access-elevated'), 'true');
  assert.equal(await trigger.getAttribute('data-access-short'), '完全权限');
  assert.equal(await trigger.locator('[data-access-mode]').textContent(), '本机用户权限');
  assert.ok(await icon('unlock').isVisible());
  assert.ok(!await icon('shield').isVisible());
  const closedComposer = await page.locator('#composer').boundingBox();
  const closedDraft = await page.locator('#message-input').boundingBox();
  const closedAnchor = await trigger.boundingBox();
  await trigger.click();
  await panel.waitFor();
  const placement = await permissionPlacement(page, info, 'left');
  assert.deepEqual(placement.composer, closedComposer);
  assert.deepEqual(placement.draft, closedDraft);
  assert.deepEqual(placement.anchor, closedAnchor);
  assert.ok(placement.bounds.width >= (info.viewport === 320 ? 180 : 200) && placement.bounds.width <= 224.5);
  const options = panel.locator('[data-access-options] button');
  assert.equal(await options.count(), 4);
  const rows = await options.evaluateAll(buttons => buttons.map(button => {
    const description = button.querySelector('span');
    const label = button.querySelector('strong');
    return {
      top:button.getBoundingClientRect().top,
      height:button.getBoundingClientRect().height,
      icon:getComputedStyle(button, '::before').width,
      checked:getComputedStyle(button, '::after').content !== 'none',
      pressed:button.getAttribute('aria-pressed') === 'true',
      name:button.getAttribute('aria-label'),
      sourceName:label.textContent,
      visualName:JSON.parse(getComputedStyle(label, '::before').content),
      sourceFont:getComputedStyle(label).fontSize,
      note:description.textContent,
      clip:getComputedStyle(description).clipPath,
      title:button.title,
      spoken:button.getAttribute('aria-description'),
    };
  }));
  const visualNames = rows.toSorted((a, b) => a.top - b.top).map(row => row.visualName);
  assert.deepEqual(visualNames, ['完全权限', '学习目录', '仅课程目录', '仅可查看']);
  for (const row of rows) {
    assert.equal(row.height, info.coarse ? 40 : 34);
    assert.equal(row.icon, '14px');
    assert.equal(row.name, row.sourceName);
    assert.equal(row.sourceFont, '0px');
    assert.ok(row.note && row.clip !== 'none');
    assert.equal(row.title, row.note);
    assert.equal(row.spoken, row.note);
    assert.equal(row.checked, row.pressed);
  }
  assert.equal(rows.filter(row => row.checked).length, 1);
  await screenshot('permission-open');
  await page.keyboard.press('Escape');
  await trigger.press('Enter');
  await panel.waitFor();
  const focusedMode = () => page.evaluate(() => document.activeElement.dataset.mode);
  assert.equal(await focusedMode(), 'danger-full-access');
  await page.keyboard.press('Shift+Tab');
  await page.locator('[data-access-close]').evaluate(node => {
    if (document.activeElement !== node) throw Error('Close button left the existing tab order');
  });
  await page.keyboard.press('Tab');
  await page.keyboard.press('ArrowDown');
  assert.equal(await focusedMode(), 'course-only');
  await page.keyboard.press('ArrowUp');
  assert.equal(await focusedMode(), 'danger-full-access');
  await page.keyboard.press('ArrowUp');
  assert.equal(await focusedMode(), 'read-only');
  await page.keyboard.press('ArrowDown');
  assert.equal(await focusedMode(), 'danger-full-access');
  let saved;
  if (exerciseSave) {
    const scope = panel.getByRole('button', {name:/仅课程目录可读写/});
    await page.route('**/api/settings/agent-access', route => route.fulfill({
      status:500, json:{error:'验收夹具暂缓保存'},
    }), {times:1});
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await panel.getByRole('status').getByText(/权限切换失败/).waitFor();
    const request = Promise.withResolvers();
    const release = Promise.withResolvers();
    await page.route('**/api/settings/agent-access', async route => {
      request.resolve();
      await release.promise;
      await route.continue();
    }, {times:1});
    await scope.click();
    await request.promise;
    try {
      await panel.getByRole('status').getByText('正在应用权限…').waitFor();
      assert.ok(await scope.isDisabled());
    } finally {
      release.resolve();
    }
    await panel.getByRole('status').getByText('权限已应用。').waitFor();
    assert.equal(await trigger.getAttribute('aria-label'), '权限 · 仅课程目录可读写');
    assert.equal(await trigger.getAttribute('data-access-short'), '仅课程目录');
    assert.equal(await trigger.getAttribute('data-access-elevated'), null);
    assert.ok(await icon('shield').isVisible());
    assert.ok(!await icon('unlock').isVisible());
    await screenshot('permission-shield');
    for (const [mode, short] of [
      ['workspace-write', '学习目录'], ['read-only', '仅可查看'], ['danger-full-access', '完全权限'],
    ]) {
      await panel.locator('[data-mode="' + mode + '"]').click();
      await panel.getByRole('status').getByText('权限已应用。').waitFor();
      assert.equal(await trigger.getAttribute('data-access-short'), short);
    }
    saved = true;
  }
  await page.keyboard.press('Escape');
  assert.ok(!await panel.isVisible());
  assert.equal(await focusId(page), 'composer-access-button');
  const fallbacks = [1440, 390].includes(info.viewport) ? await checkPlacementFallbacks(page, info, trigger) : [];
  if (info.viewport === 1440) {
    await page.locator('#settings-button').click();
    const settings = page.locator('#settings-page');
    await settings.getByRole('button', {name:'本机工具', exact:true}).click();
    await settings.locator('#agent-access-description').getByText(rows.find(row => row.pressed).note, {exact:true}).waitFor();
    await settings.locator('[data-return]').click();
  }
  return {...placement, closedComposer, closedDraft, closedAnchor, fallbacks, initial, rows, visualNames, saved};
}

async function checkToolbarTab(page) {
  const order = [
    'attach-button', 'voice-button', 'prepare-course-video', 'composer-model-button', 'composer-access-button', 'send-button',
  ];
  await page.locator('#attach-button').focus();
  const forward = [await focusId(page)];
  for (const id of order.slice(1)) {
    await page.keyboard.press('Tab');
    const focused = await focusId(page);
    assert.equal(focused, id);
    forward.push(focused);
  }
  const backward = [await focusId(page)];
  for (const id of order.slice(0, -1).reverse()) {
    await page.keyboard.press('Shift+Tab');
    const focused = await focusId(page);
    assert.equal(focused, id);
    backward.push(focused);
  }
  return {forward, backward};
}

async function checkKeyboardAndUpload(page, screenshot) {
  const input = page.locator('#message-input');
  const send = page.locator('#send-button');
  await input.fill('这里留一条输入区验收草稿');
  await input.press('Shift+Enter');
  assert.match(await input.inputValue(), /\n$/);
  const before = await send.boundingBox();
  const request = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route(url=>url.pathname==='/api/upload', async route => {
    request.resolve();
    await release.promise;
    await route.continue();
  }, {times:1});
  await page.locator('#file-input').setInputFiles({name:'验收.txt', mimeType:'text/plain', buffer:Buffer.from('隔离验收')});
  await request.promise;
  let during;
  try {
    assert.equal(await send.getAttribute('aria-busy'), 'true');
    assert.equal(await send.locator('span').textContent(), '上传中');
    assert.ok(await send.isDisabled());
    during = await send.boundingBox();
    assert.deepEqual(during, before);
    await screenshot('uploading');
  } finally {
    release.resolve();
  }
  await page.locator('#attachment-tray').getByText('验收.txt', {exact:false}).waitFor();
  await page.locator('#attachment-tray [data-remove-attachment]').click();
  return {before, during};
}

try {
  const base = await app.listen();
  assert.notEqual(new URL(base).port, '3211');
  const {course, teacher} = await app.store.createCourse({name:'概率统计'});
  const id = randomUUID();
  const scope = {courseId:course.id, classroomId:id, strict:true};
  const source = await productClassroom(scope);
  try {
    await seedVideo(app.store, course, await prepareClassroomArtifact(source.artifactFile, scope), {id});
  } finally {
    await source.cleanup();
  }
  for (const engine of useEngines) {
    const browser = await playwright[engine].launch();
    try {
      for (const width of [1440, 780, 561, 560, 390, 320]) {
        const page = await browser.newPage({
          viewport:{width, height:width === 1440 ? 900 : 844}, hasTouch:width <= 390,
        });
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        page.setDefaultTimeout(10000);
        try {
          await page.route(/^https?:/, route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
          const model = page.locator('#composer-model-button');
          const name = model.locator('[data-model-name]');
          const shot = scene => page.screenshot({path:path.join(output, engine + '-' + width + '-' + scene + '.png'), animations:'disabled'});
          async function record(scene) {
            const info = await measure(page, scene);
            assert.equal(info.coarse, width <= 390);
            metrics.push({engine, version:browser.version(), scene, ...info});
            await shot(scene);
            return metrics.at(-1);
          }
          if (width === 320) {
            await page.route('**/api/teachers/' + encodeURIComponent(teacher.id) + '/model', async route => {
              const response = await route.fetch();
              const data = await response.json();
              data.models.find(item => item.id === data.selection.model).label = longModel;
              await route.fulfill({response, json:data});
            });
          }
          await page.goto(base + '/#chat/' + encodeURIComponent(teacher.id));
          const videoButton = page.locator('.composer-tools').getByRole('button', {name:'视频课堂', exact:true});
          await videoButton.waitFor();
          await name.getByText(width === 320 ? longModel : 'DeepSeek Flash', {exact:true}).waitFor();
          await page.evaluate(() => document.fonts.ready);
          await page.locator('#message-input').fill('请把这个推导的第二步再讲一遍。');
          const tutor = await record(width === 320 ? 'long-model' : 'tutor');
          assert.equal(tutor.rows, width === 320 ? 2 : 1);
          if (width === 560 || width === 561) {
            assert.deepEqual(errors, []);
            continue;
          }
          tutor.tab = await checkToolbarTab(page);
          if (width === 390) {
            await videoButton.press('Enter');
            assert.equal(await videoButton.getAttribute('aria-pressed'), 'true');
            assert.ok(await page.locator('#video-intent').isVisible());
            await videoButton.press('Space');
            assert.equal(await videoButton.getAttribute('aria-pressed'), 'false');
            assert.ok(!await page.locator('#video-intent').isVisible());
            tutor.videoKeyboard = true;
          }
          if (width === 1440) {
            assert.equal(tutor.rows, 1);
            await page.locator('#pane-divider').press('ArrowLeft');
            assert.equal((await record('tutor-narrower-split')).rows, 1);
            await page.locator('#pane-divider').press('Home');
            assert.equal((await record('tutor-minimum-split')).rows, 2);
            await page.locator('#pane-divider').press('Enter');
            await page.waitForFunction(() => document.querySelector('.composer-tools').clientWidth >= 464);
          }
          if (width === 320) assert.ok(tutor.modelText.length > 1);
          tutor.permissions = await permissions(page, tutor, shot, width === 390);
          if (width <= 390) tutor.keyboardAndUpload = await checkKeyboardAndUpload(page, shot);
          if (width === 320) {
            assert.deepEqual(errors, []);
            continue;
          }

          await page.goto(base + '/#chat/advisor');
          await name.getByText('DeepSeek Flash', {exact:true}).waitFor();
          const advisor = await record('advisor');
          if (width === 1440) assert.equal(advisor.rows, 1);

          await page.goto(base + '/#chat/' + encodeURIComponent(teacher.id));
          await page.locator('#message-input:enabled').waitFor();
          await page.goto(base + '/#video/' + encodeURIComponent(course.id) + '/' + id);
          await page.locator('#video-classroom iframe').waitFor();
          const split = page.getByRole('button', {name:'分栏查看私教', exact:true});
          if (await split.isVisible()) await split.click();
          await page.locator('#workspace[data-layout=split-video]').waitFor();
          if (!await model.isVisible()) {
            await shot('video-stage');
            await page.locator('#mobile-chat').click();
          }
          await name.getByText('DeepSeek Flash', {exact:true}).waitFor();
          const video = await record('video-chat');
          if (width === 1440) assert.equal(video.rows, video.toolbar.width < (video.controls.some(c=>c.id==="prepare-course-video") ? 384 : 338) ? 2 : 1);
        } finally {
          await page.close();
        }
        assert.deepEqual(errors, []);
      }
    } finally {
      await browser.close();
    }
  }
  console.log(output);
} finally {
  await writeFile(path.join(output, 'metrics.json'), JSON.stringify(metrics, null, 2));
  await app.close();
}
