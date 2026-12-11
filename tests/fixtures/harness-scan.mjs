import assert from 'node:assert/strict';
import {readdir, readFile} from 'node:fs/promises';
import path from 'node:path';

const excludedSubjectContent=/概率统计|微观经济学|微分方程|财务会计|供需与税负|条件概率的三步|Qd = 100|拉格朗日乘子|应收账款附注|3x\+4=19/;
const retiredGuard="export const retiredTool = name => name === 'check_math';";

export async function assertGenericRuntime(project, directories=['server','public']) {
  for(const directory of directories){
    const root=path.join(project,directory);
    const entries=await readdir(root,{recursive:true,withFileTypes:true});
    for(const entry of entries){
      if(!entry.isFile() || !/\.(mjs|js|html|md|yml|json|css)$/.test(entry.name))continue;
      const filename=path.join(entry.parentPath,entry.name);
      const name=path.relative(project,filename);
      const contents=await readFile(filename,'utf8');
      const source=name==='server/runtime/tool-access.mjs'?contents.replace(retiredGuard,''):contents;
      assert.doesNotMatch(name,/math-check|rendering-fixture/);
      assert.doesNotMatch(source,excludedSubjectContent,name);
      assert.doesNotMatch(source,/\bcheck_math\b|检查算式/,name);
      assert.doesNotMatch(source,/(?:materials|courses)\.length\s*===?\s*(?:173|109|21|9|34)\b/,name);
    }
  }
}
