import path from 'node:path';
import test from 'node:test';
import {assertGenericRuntime} from './fixtures/harness-scan.mjs';

test('student runtime, templates and public assets stay subject-neutral',async()=>{
  await assertGenericRuntime(path.resolve('.'));
});
