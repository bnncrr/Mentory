import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {checkForUpdate, updateCheckEnabled} from '../server/update-check.mjs';

async function fixture(t, respond) {
  const dataDir = await mkdtemp(join(tmpdir(), 'mentory-update-'));
  const requests = [];
  const notifications = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    respond(request, response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(dataDir, {recursive:true, force:true});
  });
  const url = new URL('http://127.0.0.1:' + server.address().port + '/latest');
  return {
    requests, notifications, dataDir,
    check:options=>checkForUpdate({dataDir, url, currentVersion:'0.1.0',
      notify:message=>notifications.push(message), ...options}),
  };
}

test('only a higher valid SemVer announces the GitHub install command', async t => {
  for (const [currentVersion, tag, expected] of [
    ['0.1.9', 'v0.1.10', '0.1.10'],
    ['0.1.0-rc.2', 'v0.1.0', '0.1.0'],
    ['0.1.0', 'v0.1.0-rc.3', undefined],
    ['0.1.0+local', 'v0.1.0+github', undefined],
    ['0.1.0', 'latest', undefined],
  ]){
    await t.test(tag, async t => {
      const {check, requests, notifications} = await fixture(t, (_req, res) => {
        res.end(JSON.stringify({tag_name:tag}));
      });
      await check({currentVersion});
      assert.deepEqual(requests, ['/latest']);
      if(expected){
        assert.equal(notifications.length, 1);
        assert.ok(notifications[0].includes(expected));
        assert.match(notifications[0], /有新版本.*New version available.*npm install -g github:bnncrr\/Mentory/);
      } else assert.deepEqual(notifications, []);
    });
  }
});

test('a failed attempt is persisted and throttled for exactly 24 hours', async t => {
  const {check, dataDir, requests, notifications} = await fixture(t, (_req, res) => {
    res.writeHead(503).end();
  });
  const day = 24 * 60 * 60 * 1000;
  let timestamp = 2 * day;
  const now = () => timestamp;
  await check({now});
  assert.equal(await readFile(join(dataDir, '.mentory-update-check'), 'utf8'), String(timestamp));
  timestamp += day - 1;
  await check({now});
  assert.deepEqual(requests, ['/latest']);
  timestamp++;
  await check({now});
  assert.deepEqual(requests, ['/latest', '/latest']);
  assert.deepEqual(notifications, []);
});

test('timeouts, disconnected peers and redirects stay silent and make only one request', {timeout:5000}, async t => {
  const failures = {
    'unresponsive peer':(_req, _res)=>{},
    'partial response':(_req, res)=>{res.writeHead(200).flushHeaders();res.write('{"tag_name":');},
    'lost connection':(req, _res)=>{req.socket.destroy();},
    redirect:(_req, res)=>{res.writeHead(302,{Location:'/other'}).end();},
  };
  for (const [mode, respond] of Object.entries(failures)){
    await t.test(mode, async t => {
      const {check, requests, notifications} = await fixture(t, respond);
      await check({timeoutMs:80});
      assert.deepEqual(requests, ['/latest']);
      assert.deepEqual(notifications, []);
    });
  }
});

test('the CLI flag, environment opt-out, test and read-only modes disable checks', () => {
  assert.equal(updateCheckEnabled({}, {}, {}), true);
  assert.equal(updateCheckEnabled({noUpdateCheck:true}, {}, {}), false);
  assert.equal(updateCheckEnabled({}, {}, {MENTORY_NO_UPDATE_CHECK:'1'}), false);
  assert.equal(updateCheckEnabled({}, {}, {MENTORY_NO_UPDATE_CHECK:'0'}), true);
  assert.equal(updateCheckEnabled({}, {}, {NODE_ENV:'test'}), false);
  assert.equal(updateCheckEnabled({}, {}, {NODE_TEST_CONTEXT:'child-v8'}), false);
  assert.equal(updateCheckEnabled({mock:true}, {}, {}), false);
  assert.equal(updateCheckEnabled({showcaseTrial:true}, {}, {}), false);
  assert.equal(updateCheckEnabled({}, {showcase:true}, {}), false);
});
