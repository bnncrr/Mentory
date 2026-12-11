import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';

const entry=fileURLToPath(new URL('./from-zero-browser.mjs',import.meta.url));
const child=spawn(process.execPath,[entry,'--mode','wire','--case','four-courses','--learning-loop'],{stdio:'inherit'});
const [code]=await once(child,'exit');
process.exitCode=code??1;
