import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PNG } from 'pngjs';
import { createApp } from '../server/app.mjs';
import { registerCourseMaterials } from '../server/materials.mjs';
import { backupWorkspace, restoreWorkspace, verifyWorkspaceBackup } from '../scripts/workspace-data.mjs';
import { respond } from './fixtures/anthropic-wire.mjs';

const json = async file => JSON.parse(await fs.readFile(file, 'utf8'));

async function privateFolder(t) {
  const folder = await fs.mkdtemp(path.join(tmpdir(), 'mentory-data-test-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  return folder;
}

test('验证备份拒绝运行中的来源、已存在的目标和变更的文件', async t => {
  const folder = await privateFolder(t);
  const source = path.join(folder, '旧空间');
  const backup = path.join(folder, '备份');
  const target = path.join(folder, '新空间');
  const sourceAlias = path.join(folder, '旧配置路径');
  await fs.symlink(source, sourceAlias);
  const app = await createApp({ dataDir: source, port: 0, mock: true });
  try {
    const before = await fs.readFile(app.store.stateFile);
    await assert.rejects(backupWorkspace(source, backup), /正在使用/);
    assert.deepEqual(await fs.readFile(app.store.stateFile), before);
  } finally { await app.close(); }
  const aliasLink = path.join('headteacher', '临时参考');
  const plan = path.join(sourceAlias, 'PLAN.md');
  await fs.symlink(plan, path.join(source, aliasLink));
  const backedUp = await backupWorkspace(sourceAlias, backup);
  assert.equal((await fs.stat(backup)).mode & 0o777, 0o700);
  assert.equal((await verifyWorkspaceBackup(backup)).workspaceId, backedUp.workspaceId);
  await assert.rejects(restoreWorkspace(backup, source), /已经存在/);
  const aliasCopy = path.join(folder, '迁移链接');
  await restoreWorkspace(backup, aliasCopy);
  assert.equal(await fs.readlink(path.join(aliasCopy, aliasLink)), path.join(aliasCopy, 'PLAN.md'));
  await fs.writeFile(path.join(backup, 'workspace', 'PLAN.md'), '损坏测试');
  await assert.rejects(verifyWorkspaceBackup(backup), /清单校验失败/);
  await assert.rejects(restoreWorkspace(backup, target), /清单校验失败/);
  await assert.rejects(fs.stat(target), { code: 'ENOENT' });
});

test('迁移保留私聊与群聊的原生会话，课堂重新打开原图、笔迹和出处', { timeout: 60000 }, async t => {
  const folder = await fs.mkdtemp(path.join(tmpdir(), 'mentory-data-test-'));
  const source = path.join(folder, '旧空间');
  const backup = path.join(folder, '备份');
  const target = path.join(folder, '新空间');
  const originalImage = new PNG({ width: 32, height: 16 });
  originalImage.data.fill(100);
  const image = PNG.sync.write(originalImage);
  originalImage.data.fill(150);
  const originalCapture = PNG.sync.write(originalImage);
  const wire = [];
  let historyRequest;
  const model = http.createServer(async (req, res) => {
    if (!req.url.endsWith('/messages')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'deepseek-flash' }] }));
      return;
    }
    const request = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    wire.push(request);
    if (historyRequest && request.tools?.some(tool => tool.name === 'board_read')) {
      const messageId = historyRequest;
      historyRequest = undefined;
      return respond(res, { tool: 'board_read', input: { messageId } });
    }
    respond(res, { text: '从课堂原件继续讨论。' });
  });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  let app, base;
  t.after(async () => {
    try { await app?.close(); }
    finally {
      model.closeAllConnections();
      await new Promise(resolve => model.close(resolve));
      await fs.rm(folder, { recursive: true, force: true });
    }
  });
  async function start(dataDir) {
    // Fixed PNG fixture checks byte-level transfer and DSH image attachment
    // persistence. Rendering and actual screenshot pixels have browser tests.
    const snapshotService = { capture: async (draft, { id }) => {
      const captures = path.join(dataDir, 'submissions');
      await fs.mkdir(captures, { recursive: true });
      const imagePath = path.join(captures, `${id}.png`);
      const saved = { ...draft, id, imagePath, imageUrl: `/files/submissions/${id}.png`,
        imageSha256: createHash('sha256').update(originalCapture).digest('hex') };
      await fs.writeFile(imagePath, originalCapture);
      await fs.writeFile(path.join(captures, `${id}.json`), JSON.stringify(saved));
      return saved;
    } };
    app = await createApp({ dataDir, port: 0, model: 'deepseek-flash', baseUrl: 'http://127.0.0.1:' + model.address().port,
      lessonReview: false, snapshotService });
    base = await app.listen();
  }
  async function api(route, input) {
    const res = await fetch(base + route, input && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
    const body = await res.json();
    assert.ok(res.ok, body.error || route);
    return body;
  }
  async function turn(teacherId, text, extra = {}) {
    const { runId } = await api('/api/messages', { teacherId, text, ...extra });
    for (let i = 0; i < 500; i++) {
      const run = await api('/api/runs/' + runId);
      if (['error', 'interrupted', 'cancelled'].includes(run.status)) assert.fail(run.error);
      if (run.status === 'complete') return run;
      await delay(25);
    }
    assert.fail('课堂未完成');
  }
  const privateText = `私聊原答中的路径原话：${source}/手写原件`;
  const groupText = '这是迁移之前的公开讨论。';
  await start(source);
  assert.deepEqual((await api('/api/state')).teachers.map(t => t.id), ['advisor']);
  const { course, teacher } = await api('/api/courses', { name: '概率实验' });
  const { teacher: other } = await api(`/api/courses/${course.id}/teachers`, { name: '并行教师' });
  const { group } = await api(`/api/courses/${course.id}/groups`, { name: '概率讨论', teacherIds: [teacher.id, other.id] });
  await api('/api/plan', { items: [{ id: 'stable-plan-item', title: '核对原答', courseId: course.id, dueDate: '2026-12-08' }] });
  const originalPath = path.join(course.workDir, '原答.png');
  await fs.writeFile(originalPath, image);
  const media = await registerCourseMaterials(app.store, teacher, { workPath:path.basename(originalPath) });
  const board = app.store.getBoard(teacher.id);
  board.pages[0].blocks.push({ id: 'stable-paper', type: 'markdown', markdown: '原题 $p(x)=2x$' });
  board.pages[0].ink.push({ id: 'red-stroke', color: '#da382b', width: 4, points: [{ x: 25, y: 30 }, { x: 31, y: 35 }] });
  await api('/api/boards/' + teacher.id, { board, expectedVersion: board.version });
  const submittedBoard = app.store.getBoard(teacher.id);
  const privateRun = await turn(teacher.id, privateText, {
    attachments: [media.id], references: [{ materialId: media.id, scope: 'file' }], submission: { board: submittedBoard },
  });
  const roomRun = await turn(group.id, groupText);
  const stateBefore = app.store.getSnapshot();
  await app.close();
  app = undefined;

  const sourceState = await fs.readFile(path.join(source, 'state.json'));
  const verified = await backupWorkspace(source, backup);
  assert.equal(verified.workspaceId, stateBefore.workspaceId);
  const moved = await restoreWorkspace(backup, target);
  assert.equal(moved.relocated, true);
  assert.ok(moved.sessions >= 2);
  const manifest = await json(path.join(backup, 'manifest.json'));
  const nativeImages = manifest.entries.filter(entry => entry.kind === 'file' && entry.path.startsWith('harness/attachments/'));
  assert.ok(nativeImages.length >= 2);
  for (const entry of nativeImages) {
    const bytes = await fs.readFile(path.join(target, entry.path));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256);
  }
  // Taking the old folder away demonstrates that no migrated read can
  // accidentally succeed by continuing to use the source's files.
  const old = path.join(folder, '回退保留');
  await fs.rename(source, old);
  await start(target);
  const stateAfter = app.store.getSnapshot();
  assert.equal(stateAfter.workspaceId, stateBefore.workspaceId);
  assert.equal(stateAfter.teachers.find(t => t.id === teacher.id).runtimeBotId,
    stateBefore.teachers.find(t => t.id === teacher.id).runtimeBotId);
  assert.equal(stateAfter.groups[0].runtimeRoomId, stateBefore.groups[0].runtimeRoomId);
  assert.deepEqual(stateAfter.plan, stateBefore.plan);
  assert.deepEqual(stateAfter.boards, stateBefore.boards);
  assert.deepEqual(stateAfter.sessions, stateBefore.sessions);
  const submitted = app.store.getMessage(teacher.id, privateRun.userMessageId);
  assert.equal(submitted.text, privateText);
  assert.equal(submitted.attachments[0].id, media.id);
  assert.equal(submitted.attachments[0].sourcePath, originalPath);
  assert.ok(submitted.attachments[0].path.startsWith(target + path.sep));
  assert.equal(submitted.references[0].imagePath, submitted.attachments[0].path);
  assert.equal(submitted.submission.imagePath, path.join(target, 'submissions', `${privateRun.id}.png`));
  assert.equal((await json(submitted.submission.imagePath.replace(/\.png$/, '.json'))).imagePath, submitted.submission.imagePath);
  const imageResponse = await fetch(base + media.url);
  assert.equal(imageResponse.status, 200);
  assert.deepEqual(Buffer.from(await imageResponse.arrayBuffer()), image);
  const history = await api(`/api/teachers/${teacher.id}/messages/${privateRun.userMessageId}/board`);
  assert.equal(history.board.pages[0].ink[0].id, 'red-stroke');
  assert.deepEqual(Buffer.from(await (await fetch(base + history.imageUrl)).arrayBuffer()), originalCapture);
  assert.equal(app.store.getMessage(group.id, roomRun.userMessageId).text, groupText);

  wire.length = 0;
  historyRequest = privateRun.userMessageId;
  await turn(teacher.id, '搬迁后从我的私聊原答继续。');
  const historicalAnswers = wire.flatMap(request => request.messages).filter(message => Array.isArray(message.content) &&
    message.content.some(block => block.type === 'text' && block.text.includes(privateText)));
  const imageCounts = historicalAnswers.map(message => message.content.filter(block => block.type === 'image').length);
  assert.ok(imageCounts.some(count => count >= 1), `历史原答的各次协议图片数：${JSON.stringify(imageCounts)}`);
  assert.ok(wire.some(request => request.messages.some(message => Array.isArray(message.content) &&
    message.content.some(block => block.type === 'text' && block.text.includes('发送时可见的黑板区域')) &&
    message.content.some(block => block.type === 'image'))), '老师可以读回指定历史原图');
  const privateSessionId = stateBefore.sessions[teacher.id].at(-1).id;
  assert.equal(app.store.getSnapshot().sessions[teacher.id].at(-1).id, privateSessionId);
  wire.length = 0;
  await turn(group.id, '搬迁后继续这个公开讨论。');
  assert.ok(wire.some(request => JSON.stringify(request.messages).includes(groupText)));
  assert.ok(wire.every(request => !JSON.stringify(request).includes(privateText)));
  await app.close();
  app = undefined;

  const restored = await restoreWorkspace(backup, source);
  assert.equal(restored.relocated, false);
  assert.deepEqual(await fs.readFile(path.join(source, 'state.json')), sourceState);
  assert.deepEqual(await fs.readFile(path.join(old, 'state.json')), sourceState);
  await start(source);
  wire.length = 0;
  await turn(teacher.id, '按原版备份继续。');
  assert.ok(wire.some(request => JSON.stringify(request.messages).includes(privateText)));
  assert.ok(wire.every(request => !JSON.stringify(request).includes('搬迁后从我的私聊原答继续。')));
});
