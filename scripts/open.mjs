import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { configuration } from '../server/config.mjs';
import { checkMentory, waitForMentory } from './service-health.mjs';

const exec = promisify(execFile);
const url = `http://127.0.0.1:${configuration().port}`;
if (!(await checkMentory(url))) {
  await exec('systemctl', ['--user', 'start', 'mentory.service']);
  await waitForMentory(url);
}
await exec('xdg-open', [url]);
