import {dirname, isAbsolute, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

// Keep the kit's Linux font metadata under the running Mentory profile.
const home = process.env.DSH_HOME;
if (process.platform === 'linux' && home && isAbsolute(home)) {
  process.env.XDG_CACHE_HOME = join(home, 'office-cache');
}
const kit = dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/libreoffice-kit/package.json')));
await import(pathToFileURL(join(kit, 'lib/cli.js')).href);
