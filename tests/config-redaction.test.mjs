import assert from 'node:assert/strict';
import test from 'node:test';
import {safeError} from '../server/config.mjs';

test('safeError masks provider headers and key fields before truncating diagnostics', () => {
  const secret = 'fixture.opaque+token/123=';
  for (const header of [
    'Authorization: Bearer ' + secret,
    'authorization: Basic ' + secret,
    'Authorization: Token ' + secret,
    'API Key: ' + secret,
    'X-Api-Key: ' + secret,
    JSON.stringify({Authorization:'Bearer ' + secret, 'x-api-key':secret, apiKey:secret}),
    "api_key='" + secret + "'",
    'Bearer ' + secret,
    ['sk', 'fixture'].join('-') + '.private',
  ]) {
    const result = safeError(new Error('HTTP 401\n' + header + '\nrequest failed'));
    assert.ok(!result.includes('fixture') && !result.includes('private'), result);
    assert.match(result, /^HTTP 401\n.*\[已隐藏凭据\].*\nrequest failed$/);
  }
  const long = safeError(new Error('x'.repeat(1160) + ' Authorization: Bearer ' + secret.repeat(100)));
  assert.ok(!long.includes('fixture') && long.length <= 1200);
  assert.equal(safeError('Authorization failed with HTTP 401'), 'Authorization failed with HTTP 401');
});
