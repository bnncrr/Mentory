import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { inspectCollection } from '../server/source-collections.mjs';
const {values}=parseArgs({options:{directory:{type:'string'},manifest:{type:'string'}}});
if(!values.directory)throw Error('用法：node scripts/import-course-directory.mjs --directory 目录 [--manifest 核验清单.json]');
const source=await inspectCollection(path.resolve(values.directory));
const count=source.files.length, assets=source.files.filter(f=>f.asset).length;
const output={directory:source.root,id:source.id,sourceFiles:count,documents:count-assets,assets,uniqueDocuments:new Set(source.files.filter(f=>!f.asset).map(f=>f.sha256)).size,skipped:source.skipped,bytes:source.files.reduce((n,f)=>n+f.size,0)};
if(values.manifest){const dest=path.resolve(values.manifest);await fs.mkdir(path.dirname(dest),{recursive:true});await fs.writeFile(dest,JSON.stringify({...output,files:source.files},null,2),{mode:0o600});}
console.log(JSON.stringify(output,null,2));
