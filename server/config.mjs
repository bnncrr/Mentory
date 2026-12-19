import path from 'node:path';
import { fileURLToPath } from 'node:url';
import manifest from '../package.json' with {type:'json'};

export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const appIdentity = {id:'mentory', name:'Mentory', version:manifest.version, port:3210};
try { process.loadEnvFile(path.join(ROOT, '.env')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
export const localSetting = name => process.env[`MENTORY_${name}`];
const numericSetting = (name,fallback) => {
  const raw = localSetting(name);
  return raw === undefined || raw === '' ? fallback : Number(raw);
};
function openMaicConnection() {
  const base = localSetting('OPENMAIC_URL');
  if (!base) return undefined;
  const url = new URL(base);
  const loopback = ['127.0.0.1','localhost','[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol==='https:' || loopback && url.protocol==='http:')) {
    throw new Error('MENTORY_OPENMAIC_URL 需要 HTTPS 或本机 HTTP 根地址。');
  }
  return {baseUrl:url.href.replace(/\/+$/,''), accessCode:localSetting('OPENMAIC_ACCESS_CODE') || ''};
}

export function configuration(overrides = {}) {
  const result = {
    root: ROOT,
    activationToken: process.env.MENTORY_ACTIVATION_TOKEN,
    host: '127.0.0.1',
    port: Number(localSetting('PORT') || appIdentity.port),
    dataDir: path.resolve(localSetting('DATA_DIR') || path.join(ROOT, 'runtime-data-video')),
    keyFile: localSetting('API_KEY_FILE') || '',
    baseUrl: localSetting('BASE_URL') || 'https://api.deepseek.com',
    model: localSetting('MODEL') || 'deepseek-flash',
    classroomProvider: localSetting('CLASSROOM_PROVIDER') || 'local',
    mock: localSetting('MOCK') === '1',
    streamIdleTimeoutMs: numericSetting('STREAM_IDLE_TIMEOUT_MS',180000),
    openMaic: openMaicConnection(),
    ...overrides,
  };
  // Node clamps negative, NaN and overflowing timer delays to roughly one millisecond.
  for (const [key,label] of [['streamIdleTimeoutMs','STREAM_IDLE_TIMEOUT_MS']]) {
    if (!Number.isSafeInteger(result[key]) || result[key] < 1 || result[key] > 2147483647)
      throw new Error(`MENTORY_${label} 应为 1 至 2147483647 之间的整数毫秒数。`);
  }
  return result;
}
export function safeError(error) {
  return String(error?.message || error || '未知错误')
    .replace(/(\b(?:authorization|x-api-key|api[ _-]?key)["']?[ \t]*[:=][ \t]*["']?(?:(?:Bearer|Basic|Token)[ \t]+)?|\bBearer[ \t]+)[^\s"',}]+/gi, '$1[已隐藏凭据]')
    .replace(/sk\x2d[A-Za-z0-9_.-]+/g, '[已隐藏凭据]')
    .slice(0, 1200);
}
