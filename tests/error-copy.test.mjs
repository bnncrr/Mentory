import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyError, studentError, studentRunView } from '../server/error-copy.mjs';
import {recoverableLesson} from '../server/learning.mjs';

test('归类技术错误：鉴权、网络、5xx、超时、取消、重启', () => {
  assert.equal(classifyError(Object.assign(new Error('no'), { status: 401 })), 'AUTH_401');
  assert.equal(classifyError(Object.assign(new Error('no'), { status: 403 })), 'AUTH_403');
  assert.equal(classifyError(new Error('HTTP 500 from upstream')), 'UPSTREAM_5XX');
  assert.equal(classifyError(new Error('fetch failed')), 'NETWORK');
  assert.equal(classifyError(new Error('aborted'), { timedOut: true }), 'TURN_TIMEOUT');
  assert.equal(classifyError(new Error('aborted'), { cancelled: true }), 'CANCELLED_BY_USER');
  assert.equal(classifyError(new Error('aborted'), { cancelled: true, closing: true }), 'SERVICE_SHUTDOWN');
});

test('已知业务 code 原样保留', () => {
  for (const code of ['GROUP_MEMBERS_PENDING', 'BOARD_VERSION_CONFLICT', 'LESSON_RECORD_CHANGED', 'CAPTURE_FAILED']) {
    assert.equal(classifyError(Object.assign(new Error('x'), { code })), code);
  }
});

test('学生文案给出可执行的下一步，历史投影保留机器码和底层原值', () => {
  assert.match(studentError('AUTH_401'), /打开连接设置检查/);
  assert.match(studentError('NETWORK'), /连不上模型服务/);
  assert.match(studentError('CANCELLED_BY_USER'), /^已停止$/);
  assert.match(studentError('UNKNOWN'), /从原问题继续/);
  const old={status:'error',errorCode:'CAPTURE_FAILED',studentError:'技术错误：失败（CAPTURE）',
    error:'MindAlong internal snapshot metadata'};
  assert.deepEqual(studentRunView(old),{...old,error:studentError('CAPTURE_FAILED'),studentError:studentError('CAPTURE_FAILED')});
  assert.match(old.error,/MindAlong/);
  assert.equal(studentRunView({status:'error',error:'HTTP 401: legacy provider message'}).error,studentError('AUTH_401'));
  assert.equal(studentRunView({status:'error',error:'unclassified raw output'}).error,studentError('UNKNOWN'));
});

test('真实中断仍可恢复', () => {
  const interrupted={status:'interrupted',userMessageId:'original',errorCode:'LESSON_REVIEW_FAILED'};
  assert.ok(recoverableLesson(interrupted));
  assert.deepEqual(studentRunView(interrupted),{...interrupted,
    error:studentError('SERVICE_SHUTDOWN'),studentError:studentError('SERVICE_SHUTDOWN')});
});
