import {readFile} from 'node:fs/promises';
import {get as httpGet} from 'node:http';
import {get as httpsGet} from 'node:https';
import {join} from 'node:path';
import {atomicWrite} from './store.mjs';

const releaseUrl = new URL('https://api.github.com/repos/bnncrr/Mentory/releases/latest');
const checkInterval = 24 * 60 * 60 * 1000;
const maxResponseBytes = 256 * 1024;

export function updateCheckEnabled(config, workspace, env = process.env) {
  return !(config.noUpdateCheck || config.mock || config.showcaseTrial || workspace?.showcase ||
    env.MENTORY_NO_UPDATE_CHECK === '1' || env.NODE_ENV === 'test' || env.NODE_TEST_CONTEXT);
}

async function latestTag(url, signal) {
  const get = url.protocol === 'https:' ? httpsGet : httpGet;
  const response = await new Promise((resolve, reject) => {
    get(url, {
      signal,
      agent:false,
      headers:{Accept:'application/vnd.github+json', 'User-Agent':'Mentory'},
    }, resolve).once('error', reject);
  });
  if(response.statusCode !== 200){
    response.destroy();
    return;
  }
  let bytes = 0;
  const chunks = [];
  for await (const chunk of response) {
    bytes += chunk.length;
    if(bytes > maxResponseBytes) return;
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')).tag_name;
}

export async function checkForUpdate({
  dataDir, currentVersion, url = releaseUrl, timeoutMs = 3000, now = Date.now,
  signal, notify = console.log,
}) {
  // The application holds the workspace's write lock while this check runs.
  const receipt = join(dataDir, '.mentory-update-check');
  try {
    const last = await readFile(receipt, 'utf8').catch(error => {
      if(error.code !== 'ENOENT') throw error;
      return '';
    });
    const timestamp = now();
    if((last && timestamp - Number(last) < checkInterval) || signal?.aborted) return;
    await atomicWrite(receipt, String(timestamp), undefined, signal);
    const deadline = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const tag = await latestTag(url, requestSignal);
    if(typeof tag !== 'string') return;
    const {default:semver} = await import('semver');
    const version = semver.valid(tag);
    if(!requestSignal.aborted && version && semver.gt(version, currentVersion)){
      notify('Mentory 有新版本 / New version available (' + version + ') · npm install -g github:bnncrr/Mentory');
    }
  } catch {
    // Update checks never interrupt a learning session or report network errors.
  }
}
