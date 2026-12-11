import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server/app.mjs';
import { respond } from './fixtures/anthropic-wire.mjs';

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const call = (tool, input) => ({ tool, input });
const bash = (description, command) => call('bash', { description, command });
const write = (file_path, content) => call('write', { file_path, content });

test('老师执行本机文件与 Python 工作，交付可下载副本，各档权限作用于工具执行', { timeout: 60000 }, async t => {
  // The workspace-write preset includes system temp, so the independent test
  // directory must use the current filesystem workspace rather than /tmp.
  const testRoot = path.resolve('test-results');
  await fs.mkdir(testRoot, { recursive: true });
  const root = await fs.mkdtemp(path.join(testRoot, 'mentory-agent-files-'));
  const dataDir = path.join(root, 'learning');
  const outside = path.join(root, 'other-files');
  await fs.mkdir(outside);
  const input = path.join(outside, 'synthetic-observations.csv');
  const inputBytes = '数值\n17\n23\n';
  await fs.writeFile(input, inputBytes);

  let app, active;
  const model = http.createServer(async (req, res) => {
    if (!req.url.endsWith('/messages')) {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ data: [{ id: 'deepseek-flash' }] }));
    }
    const request = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    if (!active || !request.tools?.length || !JSON.stringify(request.messages).includes(active.anchor)) {
      return respond(res, { text: '课堂。' });
    }
    active.requests.push(request);
    return respond(res, active.steps.shift() || { text: '本轮实际文件与计算结果已核对。' });
  });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    try { await app?.close(); }
    finally {
      model.closeAllConnections();
      await new Promise(resolve => model.close(resolve));
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  const config = { dataDir, port: 0, baseUrl: 'http://127.0.0.1:' + model.address().port, model: 'deepseek-flash', lessonReview: false,
    snapshotService: { capture: async (draft, { id }) => ({ id, pageId: draft.pageId, board: draft.board }) } };
  app = await createApp(config);
  await app.store.updateConfig({ agentAccess: 'workspace-write' });
  let base = await app.listen();

  async function api(route, input) {
    const response = await fetch(base + route, input && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
    const result = await response.json();
    assert.ok(response.ok, result.error || route);
    return result;
  }
  const { course, teacher } = await api('/api/courses', { name: '统计工具验收' });
  async function perform(anchor, steps) {
    active = { anchor, steps: [...steps], requests: [] };
    const { runId } = await api('/api/messages', { teacherId: teacher.id, text: anchor });
    let run;
    for (let i = 0; i < 500; i++) {
      run = await api('/api/runs/' + runId);
      if (['complete', 'error', 'cancelled', 'interrupted'].includes(run.status)) break;
      await delay(25);
    }
    assert.equal(run.status, 'complete', run.error);
    assert.deepEqual(active.steps, [], '未发生预期的真实工具调用');
    assert.equal(active.requests.length, steps.length + 1);
    assert.match(JSON.stringify(active.requests[0].messages), /调用原生 present.*核对成功回执/);
    for (const [i, step] of steps.entries()) {
      assert.ok(active.requests[i].tools.some(tool => tool.name === step.tool), '模型未获工具：' + step.tool);
    }
    const receipt = index => active.requests[index + 1].messages.flatMap(message => message.content || [])
      .findLast(block => block.type === 'tool_result');
    const receipts = steps.map((_, index) => receipt(index));
    active = undefined;
    assert.ok(receipts.every(Boolean), '模型应收到真实工具回执');
    return { run, receipts };
  }
  async function setMode(previousMode, mode) {
    for (let i = 0; i < 100; i++) {
      const response = await fetch(base + '/api/settings/agent-access', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ previousMode, mode }) });
      const result = await response.json();
      if (response.ok) {
        assert.equal(result.mode, mode);
        return;
      }
      assert.equal(response.status, 409, result.error);
      assert.match(result.error, /结束正在进行/);
      await delay(25);
    }
    assert.fail('等待上轮结束后仍无法更改权限');
  }

  const source = path.join(outside, 'calculate.py');
  const script = [
    'import csv, pathlib, statistics, sys',
    'with open(sys.argv[1], encoding="utf-8") as stream:',
    '    values = [int(row[0]) for row in list(csv.reader(stream))[1:]]',
    'pathlib.Path(sys.argv[2]).write_text(f"count,mean\\n{len(values)},{statistics.mean(values)}\\n", encoding="utf-8")',
    'pathlib.Path(sys.argv[3]).write_text(f"computed-mean={statistics.mean(values)}\\n", encoding="utf-8")',
    'print("computed-mean=", statistics.mean(values))',
    '',
  ].join('\n');
  const archived = path.join(outside, 'archived', path.basename(input));
  const output = path.join(course.workDir, 'result.csv');
  const summary = path.join(course.workDir, 'mean.txt');
  assert.equal((await api('/api/settings/agent-access')).mode, 'workspace-write');
  await setMode('workspace-write', 'danger-full-access');
  const session = await perform('请为合成观察表计算均值并交付 CSV。', [
    call('glob', { pattern: '*.csv', path: outside }),
    call('grep', { pattern: '^17$', path: outside, include: '*.csv' }),
    call('read', { file_path: input }),
    write(source, script),
    bash('整理样本并运行 Python 验算', [
      `mkdir ${quote(path.dirname(archived))}`,
      `mv ${quote(input)} ${quote(archived)}`,
      `python3 ${quote(source)} ${quote(archived)} ${quote(output)} ${quote(summary)}`,
    ].join(' && ')),
    call('deliver_file', { path: 'result.csv', description: '两项合成观察值的样本均值' }),
    call('present', { files: [{ path: source, description: '可复核的计算源码' }, { path: 'mean.txt' }] }),
  ]);
  assert.match(JSON.stringify(session.receipts[0]), /synthetic-observations\.csv/);
  assert.match(JSON.stringify(session.receipts[1]), /17/);
  assert.match(JSON.stringify(session.receipts[2]), /数值/);
  assert.match(JSON.stringify(session.receipts[4]), /computed-mean= 20/);
  assert.equal(await fs.readFile(source, 'utf8'), script);
  await assert.rejects(fs.readFile(input), { code: 'ENOENT' });
  assert.equal(await fs.readFile(archived, 'utf8'), inputBytes);
  const outputBytes = await fs.readFile(output, 'utf8');
  assert.equal(outputBytes, 'count,mean\n2,20\n');

  await setMode('danger-full-access', 'workspace-write');
  const localWrite = path.join(course.workDir, 'safe-write.txt');
  const localBash = path.join(course.workDir, 'safe-bash.txt');
  const deniedWrite = path.join(outside, 'denied-write.txt');
  const deniedBash = path.join(outside, 'denied-bash.txt');
  const confined = await perform('请从当前课程核对文件权限，可以写本课笔记。', [
    write(localWrite, '本课文件'),
    bash('创建本课记录', `printf %s '本课命令' > ${quote(localBash)}`),
    write(deniedWrite, '不可写'),
    bash('尝试课程外的合成测试文件', `printf %s outside > ${quote(deniedBash)}`),
    call('read', { file_path: archived }),
    bash('计算两个合成观测值的均值', "python3 -c 'print((17 + 23) / 2)'"),
    call('board_write', { blockId:'workspace-write-result', markdown:'合成观测值 17 和 23 的均值是 20。' }),
  ]);
  assert.equal(await fs.readFile(localWrite, 'utf8'), '本课文件');
  assert.equal(await fs.readFile(localBash, 'utf8'), '本课命令');
  await assert.rejects(fs.stat(deniedWrite), { code: 'ENOENT' });
  await assert.rejects(fs.stat(deniedBash), { code: 'ENOENT' });
  assert.ok(confined.receipts[2].is_error);
  assert.ok(confined.receipts[3].is_error || /denied|read-only|not permitted/i.test(JSON.stringify(confined.receipts[3])));
  assert.match(JSON.stringify(confined.receipts[4]), /数值/);
  assert.match(JSON.stringify(confined.receipts[5]), /20\.0/);
  assert.equal(Boolean(confined.receipts[6].is_error), false);
  assert.match(JSON.stringify(app.store.getBoard(teacher.id)), /合成观测值 17 和 23 的均值是 20/);

  await setMode('workspace-write', 'read-only');
  await app.close();
  app = await createApp(config);
  base = await app.listen();
  assert.equal((await api('/api/settings/agent-access')).mode, 'read-only');
  const readOnly = await perform('权限切为只读后，请用 Python 验算并核对原文件。', [
    write(localWrite, '不应覆盖'),
    bash('尝试覆盖本课测试文件', `printf %s changed > ${quote(localBash)}`),
    bash('运行只读计算', `python3 -c 'print("checker-total", 17 + 23)'`),
    call('read', { file_path: localWrite }),
  ]);
  assert.equal(await fs.readFile(localWrite, 'utf8'), '本课文件');
  assert.equal(await fs.readFile(localBash, 'utf8'), '本课命令');
  assert.ok(readOnly.receipts[0].is_error);
  assert.ok(readOnly.receipts[1].is_error || /denied|read-only|not permitted|只读文件系统|\[exit code: 1\]/i.test(JSON.stringify(readOnly.receipts[1])));
  assert.match(JSON.stringify(readOnly.receipts[2]), /checker-total 40/);
  assert.match(JSON.stringify(readOnly.receipts[3]), /本课文件/);

  for (const receipt of session.receipts.slice(-2)) assert.equal(Boolean(receipt.is_error), false, JSON.stringify(receipt));
  const presentReceipt = session.receipts.at(-1);
  assert.match(JSON.stringify(presentReceipt), /calculate\.py/);
  assert.match(JSON.stringify(presentReceipt), /mean\.txt/);
  const sessionRoot = path.join(dataDir, 'harness', 'sessions');
  const logs = (await fs.readdir(sessionRoot, { recursive: true })).filter(file => file.endsWith('.jsonl'));
  const events = (await Promise.all(logs.map(file => fs.readFile(path.join(sessionRoot, file), 'utf8'))))
    .flatMap(log => log.split('\n').filter(Boolean).map(JSON.parse));
  const persisted = events.find(event => event.type === 'tool/result' && JSON.stringify(event).includes(presentReceipt.tool_use_id));
  assert.match(JSON.stringify(persisted), /calculate\.py/);
  assert.match(JSON.stringify(persisted), /mean\.txt/);
  const detail = await api('/api/teachers/' + teacher.id);
  const answer = detail.messages.find(message => message.id === session.run.assistantMessageId);
  assert.deepEqual((answer.attachments ?? []).map(file => file.name), ['result.csv', 'calculate.py', 'mean.txt']);
  const materials = (await api('/api/courses/' + course.id)).materials;
  // Both attachment routes archive an independent copy that survives restart.
  await fs.unlink(output);
  await fs.unlink(source);
  await fs.unlink(summary);
  const expectedFiles = new Map([['result.csv', outputBytes], ['calculate.py', script], ['mean.txt', 'computed-mean=20\n']]);
  for (const attachment of answer.attachments) {
    assert.ok(materials.some(file => file.id === attachment.id && file.source === 'agent-delivery'));
    const download = await fetch(base + attachment.url);
    assert.equal(download.status, 200);
    assert.equal(await download.text(), expectedFiles.get(attachment.name));
  }
});
