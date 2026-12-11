import assert from 'node:assert/strict';
import test from 'node:test';
import {providerRows} from '../server/runtime/bootstrap.mjs';

test('provider stream idle timeout is independent from the whole-turn timeout', () => {
  const row = providerRows({
    model:'deepseek-flash', discoveredModels:['deepseek-v4-pro'],
    timeoutMs:600000, streamIdleTimeoutMs:180000, baseUrl:'http://127.0.0.1:9',
  }, 'deepseek-official', 'FIXTURE_KEY')[0];
  assert.equal(row.config.streamIdleTimeoutMs, 180000);
  assert.notEqual(row.config.streamIdleTimeoutMs, 600000);
});

test('provider rows default to a three-minute stream idle timeout', () => {
  const row = providerRows({
    model:'deepseek-flash', discoveredModels:['deepseek-v4-pro'],
    timeoutMs:600000, baseUrl:'http://127.0.0.1:9',
  }, 'deepseek-official', 'FIXTURE_KEY')[0];
  assert.equal(row.config.streamIdleTimeoutMs, 180000);
});
