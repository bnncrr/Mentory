import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {lstatSync,readFileSync,readlinkSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const slash='/';
const forbiddenPaths=[
  ['', 'home', ''].join(slash),
  ['', 'Users', ''].join(slash),
  'C:'+String.fromCharCode(92),
  'c:'+String.fromCharCode(92),
  ['file:', '', '', ''].join(slash),
].map(value=>Buffer.from(value));
const exampleKeyPrefix=['sk',''].join('-');
const keyLiteral=new RegExp('(?<![\\w-])'+exampleKeyPrefix);

function matchingLines(bytes, pattern) {
  const lines=new Set();
  let start=0, line=1;
  for (;;) {
    const match=bytes.indexOf(pattern,start);
    if(match===-1)return lines;
    for(let newline=bytes.indexOf(10,start);newline!==-1&&newline<match;newline=bytes.indexOf(10,newline+1))line++;
    lines.add(line);
    start=match+pattern.length;
  }
}

test('tracked files contain portable paths and no credential files or key literals',()=>{
  const files=execFileSync('git',['ls-files','--cached','--deduplicate','-z'],{cwd:root,encoding:'utf8'}).split('\0').filter(Boolean);
  const violations=[];
  for(const name of files){
    if(name.split('/').some(part=>part==='DeepSeek.txt'||part==='.model-keys'||(part.startsWith('.env')&&part!=='.env.example')))
      violations.push(name+' 追踪了凭据文件');
    const filename=join(root,name);
    const info=lstatSync(filename,{throwIfNoEntry:false});
    // An unstaged deletion has no working-tree contents to scan.
    if(!info||info.isDirectory())continue;
    const bytes=info.isSymbolicLink()?readlinkSync(filename,{encoding:'buffer'}):readFileSync(filename);
    const pathLines=new Set(forbiddenPaths.flatMap(pattern=>[...matchingLines(bytes,pattern)]));
    for(const line of [...pathLines].sort((a,b)=>a-b))violations.push(name+':'+line+' 含本机绝对路径');
    const content=bytes.toString('utf8');
    if(!bytes.includes(0)&&!content.includes('\uFFFD')) {
      for(const [i,line] of content.split('\n').entries())
        if(keyLiteral.test(line))violations.push(name+':'+(i+1)+' 含密钥前缀字面量');
    }
  }
  assert.deepEqual(violations,[],'跟踪文件须可移植，凭据由运行时提供');
});
