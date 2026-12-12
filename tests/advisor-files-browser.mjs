import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import {createRequire} from 'node:module';
import {setTimeout as delay} from 'node:timers/promises';
import path from 'node:path';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

const results=path.resolve('test-results');
await fs.mkdir(results,{recursive:true});
const dir=await fs.mkdtemp(path.join(results,'advisor-files-'));
const dataDir=path.join(dir,'data'), sources=path.join(dir,'materials'), keyFile=path.join(dir,'loopback-key');
await fs.mkdir(sources);
await fs.writeFile(keyFile,'offline-advisor-files-fixture',{mode:0o600});
process.env.PLAYWRIGHT_BROWSERS_PATH=path.resolve('.tools/browsers');
const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const steps=[], wire=[];
const provider=http.createServer(async(req,res)=>{
  if(!req.url.endsWith('/messages')){
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({data:[{id:'deepseek-flash'}]}));
    return;
  }
  const chunks=[];
  for await(const chunk of req)chunks.push(chunk);
  const body=JSON.parse(Buffer.concat(chunks).toString());
  if(!body.tools?.length)return respond(res,{text:'考试通知'});
  wire.push(body);
  respond(res,steps.shift()||{text:'无预期的测试请求。'});
});
await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
const options={dataDir,keyFile,model:'deepseek-flash',port:0,mock:false,lessonReview:false,openMaic:undefined,
  baseUrl:'http://127.0.0.1:'+provider.address().port};
let app,browser;
try{
  app=await createApp(options);
  const base=await app.listen();
  const probability=(await app.store.createCourse({name:'概率统计'})).course;
  const accounting=(await app.store.createCourse({name:'财务会计'})).course;
  await app.store.updatePlan({items:[
    {id:'probability-exam',title:'概率统计考试',courseId:probability.id,scheduledDate:'2026-12-12'},
    {id:'accounting-exam',title:'财务会计考试',courseId:accounting.id},
  ]});
  const previous=await app.store.uploadMaterial({teacherId:'advisor',name:'旧作业.txt',data:Buffer.from('Submitted in the earlier conversation.').toString('base64')});
  const previousMessage=await app.store.addMessage('advisor',{role:'user',text:'这是之前还没归课的作业。',attachments:[previous]});
  browser=await chromium.launch();
  const page=await browser.newPage({viewport:{width:1350,height:950}}), errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.setContent('<h1>Exam notice</h1><p>Cover page</p><section style="break-before:page"><h1>Exam schedule</h1><p>Probability: 2026-12-14</p><p>Accounting: 2026-12-18</p></section>');
  const notice={name:'跨科考试通知.pdf',mimeType:'application/pdf',buffer:await page.pdf()};
  await page.setContent('<h1>Different announcement with the same filename</h1>');
  const otherNotice={...notice,buffer:await page.pdf()};
  const importPath=path.join(sources,'复习清单.txt');
  await fs.writeFile(importPath,'Bring a pencil and student ID.');
  const directory=(folder='',currentBase=base)=>page.request.get(currentBase+'/api/advisor/library-directory?'+new URLSearchParams({path:folder})).then(response=>response.json());
  const fileRow=id=>page.locator(`.lib-file:has([data-lib-preview="${id}"])`);
  async function upload(file){
    const picker=page.waitForEvent('filechooser');
    const receipt=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/upload'&&response.request().method()==='POST');
    await page.locator('[data-course-upload=advisor]').click();
    await (await picker).setFiles(file);
    return receipt;
  }
  await page.goto(base+'/#files/advisor');
  await page.getByRole('heading',{name:/^班主任文件/}).waitFor();
  const uploaded=await upload(notice);
  assert.ok(uploaded.ok(),await uploaded.text());
  const original=await uploaded.json();
  await fileRow(original.id).waitFor();
  const collision=await upload(otherNotice);
  assert.equal(collision.status(),409);
  assert.equal((await fs.readdir(path.join(dataDir,'headteacher','originals'))).length,2);

  await page.locator('[data-new-dir]').click();
  await page.getByLabel('文件夹名称').fill('期末考试');
  await page.getByRole('button',{name:'创建文件夹'}).click();
  await page.locator('.lib-breadcrumb [aria-current]').filter({hasText:'期末考试'}).waitFor();
  await page.locator('[data-lib-dir=""]').click();
  await fileRow(original.id).locator('[data-lib-edit]').click();
  await page.locator('[data-edit-section]').click();
  await page.getByLabel('移到文件夹').selectOption('期末考试');
  await page.getByRole('button',{name:'移动',exact:true}).click();
  await page.locator('.lib-breadcrumb [aria-current]').filter({hasText:'期末考试'}).waitFor();
  await fileRow(original.id).locator('[data-lib-edit]').click();
  await page.getByLabel('文件名').fill('十二月考试通知.pdf');
  await page.getByRole('button',{name:'保存名称'}).click();
  await fileRow(original.id).getByRole('button',{name:'十二月考试通知.pdf',exact:true}).waitFor();
  const moved=(await directory('期末考试')).files.find(file=>file.id===original.id);
  assert.equal(moved.url,original.url);

  assert.equal(await page.locator('[data-lib-import]').count(),0);
  assert.ok((await upload(importPath)).ok());
  await page.getByRole('button',{name:'复习清单.txt',exact:true}).waitFor();
  const rootRevision=(await directory()).revision;
  await page.locator('[data-lib-dir=""]').click();
  const sameName=await upload({...otherNotice,name:moved.name});
  assert.ok(sameName.ok(),await sameName.text());
  const second=await sameName.json();
  assert.notEqual(second.id,original.id);
  await fileRow(second.id).waitFor();
  const stale=await page.request.post(base+'/api/advisor/library-directory',{data:{action:'moveFile',id:second.id,to:'期末考试',expectedRevision:rootRevision}});
  assert.equal(stale.status(),409);
  const folderCollision=await page.request.post(base+'/api/advisor/library-directory',{data:{action:'moveFile',id:second.id,to:'期末考试'}});
  assert.equal(folderCollision.status(),409);
  await page.locator('[data-lib-dir="期末考试"]').click();
  await page.locator('.lib-breadcrumb [aria-current]').filter({hasText:'期末考试'}).waitFor();
  await page.reload();
  await page.locator('.lib-breadcrumb [aria-current]').filter({hasText:'期末考试'}).waitFor();
  await page.screenshot({animations:'disabled',path:path.join(dir,'advisor-directory.png')});

  await fileRow(original.id).locator('[data-lib-preview]').click();
  await page.getByRole('button',{name:'下一页'}).click();
  await page.getByRole('img',{name:'PDF 物理第 2 页'}).waitFor();
  await page.locator('[data-quote-advisor-file]').click();
  await page.waitForFunction(()=>document.querySelector('[data-reader-page]')?.value==='2'&&document.querySelector('.reader-pdf img')?.naturalWidth>0);
  const text='帮我从第 2 页核对两科考试日期，等我确认再更新。';
  const confirm='确认是 2026-12-14 和 2026-12-18，把日期填到原来的两项。';
  const input=page.getByLabel('给老师发消息');
  const turn=async(text,answers)=>{
    steps.push(...answers);
    await input.fill(text);
    const sending=page.waitForResponse(response=>response.url()===base+'/api/messages'&&response.request().method()==='POST');
    await page.getByRole('button',{name:'发送消息'}).click();
    const sent=await sending;
    assert.ok(sent.ok(),await sent.text());
    const receipt=await sent.json();
    for(let i=0;i<500 && ['capturing','queued','running'].includes(app.store.getRun(receipt.runId).status);i++)await delay(20);
    const run=app.store.getRun(receipt.runId);
    assert.equal(run.status,'complete',run.error);
    return receipt;
  };
  await page.locator('[data-reader-drawer]').click();
  await page.locator('[data-reader-part]').click();
  await page.locator('[data-draft-ref]').filter({hasText:'第 2 页'}).waitFor();
  const forbidden=await page.request.post(base+'/api/messages',{data:{teacherId:probability.teacherId,text:'核对其他空间的文件',references:[{materialId:original.id,page:2}]}});
  assert.equal(forbidden.status(),404);
  const first=await turn(text,[{text:'第 2 页写着概率统计 12 月 14 日、财务会计 12 月 18 日。你确认后我再更新。'}]);
  assert.equal(first.message.references[0].materialId,original.id);
  assert.equal(first.message.references[0].page,2);
  assert.equal(app.store.getPlan().items[0].dueDate,'');
  assert.match(JSON.stringify(wire[0].messages),/Probability: 2026-12-14/);
  assert.match(JSON.stringify(wire[0].messages),/Accounting: 2026-12-18/);
  const dates=['2026-12-14','2026-12-18'];
  const secondTurn=await turn(confirm,[{tool:'update_plan',input:{items:[{id:'probability-exam',dueDate:dates[0]},{id:'accounting-exam',dueDate:dates[1]}]}},{text:'两项考试的截止日已更新，原来的复习日期保留。'}]);
  assert.equal(steps.length,0);
  assert.match(JSON.stringify(wire.at(-1).messages),/2026-12-18/);
  const plan=app.store.getPlan();
  assert.deepEqual(plan.items.map(x=>[x.id,x.dueDate]),[['probability-exam',dates[0]],['accounting-exam',dates[1]]]);
  assert.equal(plan.items[0].scheduledDate,'2026-12-12');
  await page.locator('#plan-nav').click();
  await page.locator('[data-plan-view=calendar]').click();
  const calendar=page.locator('.plan-calendar');
  await calendar.locator('.cal-jump summary').click();
  await calendar.getByLabel('跳到日期').fill(dates[0]);
  await calendar.getByRole('button',{name:'前往'}).click();
  const agenda=calendar.getByRole('region',{name:'所选日期的安排'});
  await agenda.getByText('概率统计考试',{exact:true}).waitFor();
  await calendar.locator('[data-cal-day="'+dates[1]+'"]').click();
  await agenda.getByText('财务会计考试',{exact:true}).waitFor();
  await page.screenshot({animations:'disabled',path:path.join(dir,'confirmed-calendar.png')});

  await page.goto(base+'/#files/advisor');
  await page.getByRole('heading',{name:/^班主任文件/}).waitFor();
  if(!await fileRow(original.id).count())await page.locator('[data-lib-dir="期末考试"]').click();
  await fileRow(original.id).locator('[data-lib-edit]').click();
  await page.locator('[data-assign-managed]').click();
  await page.getByLabel('所属课程').selectOption(probability.id);
  await page.getByRole('button',{name:'归入课程',exact:true}).click();
  await page.getByText('文件已移入「概率统计」。',{exact:true}).waitFor();
  const routed=app.store.getCourse(probability.id).materials.find(file=>file.id===original.id);
  assert.equal(routed.id,original.id);
  assert.ok(!(await directory('期末考试')).files.some(file=>file.id===original.id));

  await app.close();
  app=await createApp({...options,port:Number(new URL(base).port)});
  await app.listen();
  await page.goto(base+'/#chat/advisor');
  const citation=page.locator(`[data-read-reference="${first.message.id}"]`);
  await citation.click();
  await page.waitForFunction(()=>document.querySelector('[data-reader-page]')?.value==='2'&&document.querySelector('.reader-pdf img')?.naturalWidth>0);
  assert.deepEqual(await fs.readFile(app.store.findUploadedOriginal(original.id).path),notice.buffer);
  await page.locator(`[data-read-attachment="${previousMessage.id}"]`).click();
  await page.locator('[data-reader-sheet]').getByText('Submitted in the earlier conversation.').waitFor();
  assert.deepEqual(app.store.getPlan(),plan);
  assert.ok(!(await directory('期末考试')).files.some(file=>file.id===original.id));
  assert.deepEqual(errors,[]);

  const phone=await browser.newPage({viewport:{width:390,height:780},isMobile:true,hasTouch:true});
  await phone.goto(base+'/#files/'+encodeURIComponent(probability.id));
  await phone.locator(`[data-lib-study="${original.id}"]`).tap();
  await phone.locator('.reader-pdf img').waitFor();
  assert.equal(await phone.locator('#mobile-jump').innerText(),'资料');
  await phone.locator('[data-reader-next]').tap();
  await phone.getByRole('img',{name:'PDF 物理第 2 页'}).waitFor();
  await phone.locator('[data-reader-drawer]').click();
  await phone.locator('[data-reader-part]').tap();
  await phone.locator('[data-draft-ref]').filter({hasText:'第 2 页'}).waitFor();
  assert.equal(await phone.locator('#mobile-chat').getAttribute('aria-pressed'),'true');
  assert.ok(await phone.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));

  const reply=(receipt)=>({receipt,run:app.store.getRun(receipt.runId),messages:app.store.getMessages('advisor').filter(message=>message.runId===receipt.runId||message.id===receipt.message.id)});
  await fs.writeFile(path.join(dir,'receipt.json'),JSON.stringify({url:base,notice:original.id,folder:moved.folder,routed:routed.url,
    first:reply(first),confirmation:reply(secondTurn),plan,wire},null,2));
  console.log('班主任普通文件、原页引用、确认后改期、旧附件和重启核对通过。',dir);
}finally{
  await browser?.close();
  await app?.close();
  provider.closeAllConnections();
  await new Promise(resolve=>provider.close(resolve));
}
