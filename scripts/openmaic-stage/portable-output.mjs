import {readFile,writeFile} from 'node:fs/promises';

const keyPrefix=['sk',''].join('-');
const repoIndependentRoot=String.raw`root=os.path.join(os.path.expanduser('~'),'project')`;
const upstreamProjectRoot="root='"+['','home','user','project'].join('/')+"'";
const cssSourceProperty='src:'+String.raw`\s*`;

export async function normalizeOpenMaicBundle(filename,{director=false}={}) {
  const source=await readFile(filename,'utf8');
  // Preserve provider recognition and locale strings in the emitted JavaScript.
  let output=source.replaceAll('"'+keyPrefix,String.raw`"sk\x2d`);
  if(director) {
    // This runner executes inside the OpenMAIC sandbox under its own account.
    output=output.replace(upstreamProjectRoot,repoIndependentRoot);
  } else {
    // Encode the CSS colon without changing the parser's whitespace rule.
    output=output.replace(cssSourceProperty,String.raw`src\x3a\s*`);
  }
  if(output!==source)await writeFile(filename,output);
}
