import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {execFile} from 'node:child_process';
import fs from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {createApp} from '../server/app.mjs';

process.env.PLAYWRIGHT_BROWSERS_PATH=path.resolve('.tools/browsers');
const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const root=await fs.mkdtemp(path.join(tmpdir(),'mentory-redacted-'));
const dataDir=path.join(root,'input'),output=path.join(root,'static'),approval=path.join(root,'allowlist.json');
const browser=await chromium.launch();
let server;
try {
  const page=await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.setContent('<p>Original source</p>');
  const pdf=await page.pdf();
  const app=await createApp({port:0,dataDir,mock:true});
  let course,teacher,file;
  try {
    ({course,teacher}=await app.store.createCourse({name:'展厅课程'}));
    file=await app.store.uploadMaterial({courseId:course.id,name:'阅读样本.pdf',data:pdf.toString('base64')});
  } finally {await app.close();}
  await fs.writeFile(approval,JSON.stringify({version:1,assets:[],teachers:{advisor:[],[teacher.id]:[]},
    courses:{[course.id]:{materials:[],videos:{}}}}));
  await promisify(execFile)(process.execPath,['scripts/export-showcase.mjs','--input',dataDir,'--allowlist',approval,
    '--output',output,'--redact-source-files']);
  const manifest=JSON.parse(await fs.readFile(path.join(output,'showcase-data/index.json'),'utf8'));
  assert.equal(manifest.redactSourceFiles,true);
  assert.ok(!Object.keys(manifest.routes).some(route=>route.includes('page-image')));
  assert.ok(!(await fs.readdir(output,{recursive:true})).some(name=>/\.pdf$/i.test(name)));
  const unexpected=[];
  const mime={'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.png':'image/png'};
  server=createServer(async (request,response)=>{
    const url=new URL(request.url,'http://localhost');
    const filename=path.resolve(output,'.'+(url.pathname==='/'?'/index.html':url.pathname));
    if(request.method!=='GET'||!filename.startsWith(output+path.sep)||/^\/(api|files|showcase-source)\//.test(url.pathname)){
      unexpected.push(url.pathname);
      return response.writeHead(403).end();
    }
    try {
      const bytes=await fs.readFile(filename);
      response.writeHead(200,{'Content-Type':mime[path.extname(filename)]||'application/octet-stream'}).end(bytes);
    } catch {response.writeHead(404).end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  await page.route('**/*',route=>{
    if(new URL(route.request().url()).origin===origin)return route.continue();
    unexpected.push('external');
    return route.abort();
  });
  const diagnostics=[];
  page.on('request',req=>{if(req.url().includes('/api/settings'))diagnostics.push(req.method());});
  await page.goto(origin+'/#settings/connection');
  await page.locator('#messages').waitFor({state:'attached'});
  await page.locator('#pinned-advisor button').first().waitFor({state:'attached'});
  assert.equal(await page.locator('#settings-page,#settings-button:visible,#composer-model-button:visible').count(),0);
  assert.deepEqual(diagnostics,[]);
  await page.goto(origin+'/#chat/'+teacher.id);
  await page.locator('#board-surface').waitFor();
  for(const selector of ['#new-page','[data-tool=text]','[data-course-actions]','#send-button']){
    assert.equal(await page.locator(selector+':visible').count(),0);
  }
  await page.locator('#open-reader').click();
  await page.locator('[data-reader-open="'+file.id+'"]').click();
  await page.locator('#showcase-copyright').getByText(/版权保护/).waitFor();
  assert.equal(await page.locator('[data-reader-sheet],.reader-float:visible').count(),0);
  await page.keyboard.press('Escape');
  await page.locator('[data-reader-close]').click();
  await page.locator('#board-surface').waitFor();
  assert.deepEqual(unexpected,[]);
  console.log('静态脱敏展厅保留目录和版权提示，无原件、页图或写入请求。');
} finally {
  await browser.close();
  if(server)await new Promise(resolve=>server.close(resolve));
  await fs.rm(root,{recursive:true,force:true});
}
