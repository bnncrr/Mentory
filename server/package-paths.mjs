import {existsSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const legacyManifest = join(root, '.runtime', 'package.json');
export const installAnchor = existsSync(join(root, '.runtime', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  ? legacyManifest : join(root, 'package.json');
export const runtimeRequire = createRequire(installAnchor);

export const packageDirectory = (name, requirePackage = runtimeRequire) =>
  dirname(requirePackage.resolve(name + '/package.json'));
export const botHostUrl = pathToFileURL(join(packageDirectory('ds-bot'), 'src', 'host') + '/');
