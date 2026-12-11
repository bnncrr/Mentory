import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import fs from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {homedir} from 'node:os';
import path from 'node:path';
import {parseArgs, promisify} from 'node:util';
import {fileURLToPath} from 'node:url';

const runCommand = promisify(execFile);
const require = createRequire(import.meta.url);
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function download(address) {
  const response = await fetch(address, {redirect:'error'});
  if (!response.ok) return {status:response.status};
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    hash.update(chunk);
  }
  return {status:response.status,size,sha256:hash.digest('hex')};
}

async function openLibrary(page, name) {
  await page.locator('#files-nav').click();
  await page.getByRole('navigation',{name:'资料位置'}).getByRole('button',{name,exact:true}).click();
  await page.locator('.lib-heading h2').getByText(name,{exact:true}).waitFor();
}

async function observeCatalog(page, name) {
  await openLibrary(page, name);
  const fileCount = await page.locator('.lib-materials > header h3 > small').textContent();
  await page.locator('[data-lib-document="INDEX.md"]').click();
  const article=page.locator('.lib-reader-page:not([hidden]) .lib-reader-sheet:not([aria-busy="true"]) article');
  await article.waitFor();
  const heading = await article.locator('h1').first().textContent();
  const indexText = await article.innerText();
  let links = [];
  const more = page.getByRole('button',{name:'继续载入下文',exact:true});
  // Reveal further text only until it provides a course-file URL to sample.
  while (true) {
    links = await article.locator('a[href]').evaluateAll(nodes=>nodes.map(link=>link.href));
    if (links.some(link=>/\/(source-collections|originals)\//.test(new URL(link).pathname)) || !await more.isVisible()) break;
    const [response] = await Promise.all([
      page.waitForResponse(row=>row.request().headers().range && new URL(row.url()).pathname.endsWith('/INDEX.md')),
      more.click(),
    ]);
    if (response.status()!==206) break;
    await response.finished();
  }
  const base = new URL(page.url()).origin;
  const sample = links.find(link=>{
    const address = new URL(link);
    return address.origin===base && /\/(source-collections|originals)\//.test(address.pathname);
  });
  return {heading,fileCount,indexedRecords:indexText.match(/本索引收录资料 (\d+) 份/)?.[1]??null,
          visibleLinks:links.length, sample:sample ? {url:sample,...await download(sample)} : null};
}

async function observeTutor(page, course, workspace) {
  const pdfPath = 'parts/概率论与数理统计_part01_p001-200.pdf';
  const markdownPath = 'ocr/part01_p001-200/part01_p001-200.md';
  const imagePath = 'ocr/part01_p001-200/images/fig001.jpg';
  await openLibrary(page, course.name);
  await page.locator('button[data-course-chat]').click();
  await page.waitForURL(url=>decodeURIComponent(url.hash)==='#chat/'+course.teacherId);

  async function file(relative) {
    const record = course.materials.find(row=>row.locations?.some(place=>place.relative===relative));
    if (!record) throw Error('资料记录未指向 '+relative);
    const search = page.getByRole('searchbox',{name:'搜索本课资料'});
    if (!await search.isVisible()) await page.locator('#open-reader').click();
    await search.fill(path.posix.basename(relative));
    const id = '[data-reader-open=' + JSON.stringify(record.id) + ']';
    const exact = '[data-entry-path=' + JSON.stringify(relative) + ']';
    const mounted = '[data-entry-path$=' + JSON.stringify('/'+relative) + ']';
    await page.locator(id+exact+', '+id+mounted).click();
    return record;
  }
  async function sampleImage(locator) {
    const visible = await locator.evaluate(async picture=>{
      await picture.decode();
      return {url:picture.currentSrc,width:picture.naturalWidth,height:picture.naturalHeight};
    });
    if (new URL(visible.url).origin!==new URL(page.url()).origin) throw Error('图像不在验收实例');
    return {...visible,...await download(visible.url)};
  }
  const pdf = await file(pdfPath);
  await page.getByRole('img',{name:'PDF 物理第 1 页',exact:true}).waitFor();
  await page.getByRole('button',{name:'下一页',exact:true}).click();
  const pageTwo = page.getByRole('img',{name:'PDF 物理第 2 页',exact:true});
  const shown = await sampleImage(pageTwo);
  const disk = path.resolve(workspace,course.directoryName,pdf.relativePath);
  if (!disk.startsWith(workspace+path.sep) || await fs.realpath(disk)!==disk) throw Error('资料文件越过工作区边界');
  const expectedPdf = await runCommand('pdftoppm',['-cropbox','-f','2','-l','2','-scale-to','1350',
    '-singlefile','-png',disk],{encoding:'buffer',maxBuffer:20*1024**2});
  await page.reload();
  const reopen = await sampleImage(pageTwo);
  await file(markdownPath);
  const shownImage=page.locator('[data-reader-sheet][data-kind="markdown"] article img[src$="/images/fig001.jpg"]');
  const image = await sampleImage(shownImage);
  await page.reload();
  return {course:course.name,pdf:{path:pdfPath,page:2,disk,independentRenderSha256:digest(expectedPdf.stdout),shown,reopen},
    markdown:{path:markdownPath,imagePath,shown:image,reopen:await sampleImage(shownImage)}};
}

async function main() {
  const {values} = parseArgs({options:{run:{type:'string'},output:{type:'string'}}});
  if (!values.run || !values.output) throw Error('用法：--run <证据目录> --output <新 JSON>');
  const run = await fs.realpath(values.run);
  const [review,instance,dialogue] = await Promise.all(['review.json','instance.json','dialogue.json']
    .map(file=>readJson(path.join(run,file))));
  const workspace = await fs.realpath(review.workspace);
  if(workspace!==path.join(run,'workspace'))throw Error('学习空间不属于本轮证据');
  const base = new URL(review.entry).origin;
  if(new URL(base).hostname!=='127.0.0.1')throw Error('验收入口必须是回环地址');
  if (!/^[a-f0-9]{7,40}$/.test(instance.short) || !instance.commit.startsWith(instance.short))
    throw Error('无效的发行编号');
  const release = path.join(homedir(),'.local/share/mentory/releases',instance.short);
  const provenance = await fs.readFile(path.join(release,'RELEASE-PROVENANCE'),'utf8');
  if(provenance.split('\n')[0]!=='commit '+instance.commit)throw Error('浏览器安装版本不匹配');
  process.env.PLAYWRIGHT_BROWSERS_PATH=path.join(release,'.tools/browsers');
  const {chromium} = require(path.join(release,'.tools/node_modules/playwright'));
  const browser = await chromium.launch({headless:true});
  const state = await readJson(path.join(workspace,'state.json'));
  const evidence={entry:review.entry,catalogs:{},originalDownloads:[],observations:[]};
  try {
    const page = await browser.newPage({viewport:{width:1440,height:900}});
    page.setDefaultTimeout(15000);
    await page.goto(review.entry);
    async function observe(label,fn) {
      try { return await fn(); }
      catch (cause) {
        evidence.observations.push({label,unavailable:String(cause.message).slice(0,400)});
        return null;
      }
    }
    for(const course of state.courses){
      const before = await observe(course.name+' 首次打开',()=>observeCatalog(page,course.name));
      if (before) await page.screenshot({path:path.join(run,`review-catalog-${Object.keys(evidence.catalogs).length}.png`)});
      await page.goto(review.entry);
      await page.reload();
      const after = await observe(course.name+' 刷新后',()=>observeCatalog(page,course.name));
      evidence.catalogs[course.name] = {before,after};
      await page.goto(review.entry);
    }
    evidence.advisor = await observe('班主任空间中的待确认文件',async()=>{
      await openLibrary(page,'班主任空间');
      const pending = await page.locator('.lib-pending').allTextContents();
      await page.screenshot({path:path.join(run,'review-advisor-library.png')});
      return {pending};
    });
    await page.goto(review.entry);
    const message = dialogue.find(item=>item.id===review.studentMessageId && item.role==='user');
    for(const [index,attachment] of (message?.attachments??[]).entries()){
      const url = base+'/api/teachers/advisor/messages/'+encodeURIComponent(review.studentMessageId)+'/attachments/'+index;
      evidence.originalDownloads.push({name:attachment.name,id:attachment.id,url,
        ...await observe(attachment.name+' 原消息下载',()=>download(url))});
    }
    const probability = state.courses.find(course=>course.name==='概率统计');
    if (probability) {
      evidence.tutor = await observe('私教 PDF 与配图样本',()=>observeTutor(page,probability,workspace));
      if (evidence.tutor) await page.screenshot({path:path.join(run,'review-tutor-sample.png')});
    }
  } finally { await browser.close(); }
  await fs.writeFile(path.resolve(values.output),JSON.stringify(evidence,null,2)+'\n',{mode:0o600,flag:'wx'});
}

if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  main().catch(error=>{
    console.error(String(error.message).replace(/sk\x2d[A-Za-z0-9_-]{12,}/g,'[隐藏凭据]'));
    process.exitCode=1;
  });
}
