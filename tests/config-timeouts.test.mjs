import assert from 'node:assert/strict';
import test from 'node:test';
import {configuration} from '../server/config.mjs';

test('only the provider idle timeout is configured for chat', () => {
  const config = configuration();
  assert.equal(config.streamIdleTimeoutMs,180000);
  assert.ok(!Object.hasOwn(config,'timeoutMs'));
  assert.ok(!Object.hasOwn(config,'groupTimeoutMs'));
  assert.ok(!Object.hasOwn(config,'groupTaskBudget'));
  assert.ok(!Object.hasOwn(config,'groupParallel'));
  assert.throws(()=>configuration({streamIdleTimeoutMs:0}),/STREAM_IDLE_TIMEOUT_MS/);
});
