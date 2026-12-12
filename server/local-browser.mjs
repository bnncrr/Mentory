import {existsSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {ROOT,localSetting} from './config.mjs';

const require = createRequire(import.meta.url);

export async function launchLocalChromium(options, {root=ROOT,browserType}={}) {
  try {
    if (!browserType) {
      const legacy = path.join(root,'.tools','node_modules','playwright');
      if (existsSync(path.join(legacy,'package.json'))) {
        process.env.PLAYWRIGHT_BROWSERS_PATH ||= path.join(root,'.tools','browsers');
        browserType = require(legacy).chromium;
      } else {
        browserType = require('playwright-core').chromium;
      }
    }
    const executablePath = localSetting('CHROMIUM_PATH');
    // Mentory drains requests and closes its browsers on shutdown. Playwright's
    // default SIGINT handler would terminate the server with code 130 first.
    return await browserType.launch({handleSIGINT:false,handleSIGTERM:false,...(executablePath ? {executablePath} : {}),...options});
  } catch (cause) {
    throw Object.assign(new Error('此功能需要 Chromium。请安装 Playwright Chromium，或用 MENTORY_CHROMIUM_PATH 指定本机浏览器。',{cause}),{
      status:503,code:'LOCAL_CHROMIUM_UNAVAILABLE',
    });
  }
}
