import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {mkdtemp, open, rm, stat, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {zipSync} from 'fflate';
import {createApp} from '../server/app.mjs';
import {routeMaterial} from '../server/materials.mjs';

const digest = async filename => {
  const hash=createHash('sha256');
  for await(const bytes of createReadStream(filename))hash.update(bytes);
  return hash.digest('hex');
};

test('已发送的大 ZIP 原消息保留下载入口，不读取整包做预览', async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'mentory-archive-reader-'));
  let app;
  t.after(async()=>{await app?.close();await rm(root,{recursive:true,force:true});});
  app=await createApp({dataDir:path.join(root,'workspace'),port:0,previousPort:0,keyFile:'',mock:true});
  const base=await app.listen(), name='合成附件.ZIP', size=50*1024*1024+1;
  const filename=path.join(root,'synthetic.zip'), fd=await open(filename,'wx');
  try {await fd.truncate(size);} finally {await fd.close();}
  const fileHash=await digest(filename);
  const post=async (route,value,status)=>{
    const response=await fetch(base+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(value)});
    const result=await response.json();
    assert.equal(response.status,status,JSON.stringify(result));
    return result;
  };
  const id=randomUUID(), item=randomUUID(), workspaceId=app.store.getWorkspace().id;
  await post('/api/upload/batches',{id,workspaceId,courseId:null,teacherId:'advisor',attach:true,contact:'advisor',streaming:true,
    items:[{id:item,name,size,sha256:null}]},201);
  const uploaded=await fetch(base+'/api/upload?'+new URLSearchParams({batchId:id,itemId:item,name}),{
    method:'POST',headers:{'content-type':'application/octet-stream'},body:createReadStream(filename),duplex:'half',
  });
  assert.equal(uploaded.status,200);
  const receipt=await uploaded.json();
  assert.equal(receipt.sha256,fileHash);
  const {message}=await post('/api/messages',{teacherId:'advisor',text:'保存这份合成附件',attachments:[receipt.id]},200);
  const attachment=app.store.getMessage('advisor',message.id).attachments[0];
  assert.equal(await digest(attachment.path),fileHash);
  const source='/api/teachers/advisor/messages/'+message.id+'/attachments/0';
  const getJson=async route=>{
    const response=await fetch(base+route);
    return {status:response.status,body:await response.json()};
  };
  const page=await getJson(source+'/page?page=1');
  assert.equal(page.status,200,JSON.stringify(page.body));
  assert.equal(page.body.kind,'binary');
  assert.equal(page.body.archiveDownload,true);
  assert.equal(page.body.sha256,fileHash);
  assert.equal(page.body.text,'');
  const raw=await fetch(base+source+'?download=1',{headers:{range:'bytes=0-7'}});
  assert.equal(raw.status,206);
  assert.match(raw.headers.get('content-disposition'),/^attachment;/);
  assert.equal(raw.headers.get('content-range'),`bytes 0-7/${size}`);
  assert.deepEqual(Buffer.from(await raw.arrayBuffer()),Buffer.alloc(8));
  const tamper=await open(attachment.path,'r+');
  try {await tamper.write(Buffer.from([42]),0,1,0);} finally {await tamper.close();}
  assert.equal((await stat(attachment.path)).size,size);
  assert.notEqual(await digest(attachment.path),fileHash);
  const drift=await getJson(source+'/page?page=1');
  assert.equal(drift.status,409);
  assert.equal(drift.body.code,'ORIGINAL_ATTACHMENT_UNAVAILABLE');
  assert.match(drift.body.error,/原件已变更/);
  const download=await getJson(source+'?download=1');
  assert.equal(download.status,409);
  assert.equal(download.body.code,'ORIGINAL_ATTACHMENT_UNAVAILABLE');
});

test('大 ZIP 移入课程后停启，班主任原消息仍普通打开并下载原件', async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'mentory-moved-archive-'));
  const name='整学期讲义.ZIP', filename=path.join(root,name), mark='保留这份原件。';
  const settings={dataDir:path.join(root,'workspace'),port:0,previousPort:0,keyFile:'',mock:true};
  await writeFile(filename,zipSync({'合成讲义.txt':new Uint8Array(50*1024*1024)},{level:0}));
  const expected=await digest(filename);
  assert.ok((await stat(filename)).size>50*1024*1024);
  let app,browser,base;
  t.after(async()=>{await browser?.close();await app?.close();await rm(root,{recursive:true,force:true});});
  const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
  process.env.PLAYWRIGHT_BROWSERS_PATH??=path.resolve('.tools/browsers');
  const unhandled=[];
  const start=async()=>{
    app=await createApp(settings); base=await app.listen();
    browser=await chromium.launch();
    const page=await browser.newPage({acceptDownloads:true});
    page.on('pageerror',error=>unhandled.push(error.message));
    await page.goto(base+'/#chat/advisor');
    return page;
  };
  const first=await start(), workspaceId=app.store.getWorkspace().id;
  await first.locator('#file-input').setInputFiles(filename);
  await first.locator('#attachment-tray').getByText(name,{exact:true}).waitFor();
  await first.locator('#message-input').fill(mark);
  const [post]=await Promise.all([
    first.waitForResponse(r=>r.url()===base+'/api/messages' && r.request().method()==='POST'),
    first.getByRole('button',{name:'发送消息'}).click(),
  ]);
  assert.equal(post.status(),200);
  const {message,runId}=await post.json();
  await first.getByText(/我们先确定目标与时间/).waitFor();
  // The streamed text can arrive before the server persists the terminal receipt.
  await first.waitForFunction(async id=>{
    const response=await fetch('/api/runs/'+encodeURIComponent(id));
    return response.ok && (await response.json()).status==='complete';
  },runId);
  assert.equal(app.store.getRun(runId).status,'complete');
  const [original]=app.store.getMessage('advisor',message.id).attachments;
  const {course}=await app.store.createCourse({name:'合成课程'});
  const moved=await routeMaterial(app.store,{materialId:original.id,courseId:course.id});
  assert.deepEqual(app.store.getAdvisorFiles(),[]);
  assert.equal(await digest(moved.path),expected);
  await assert.rejects(stat(original.path),{code:'ENOENT'});
  await browser.close(); browser=null;
  await app.close(); app=null;

  const reopened=await start();
  assert.equal(app.store.getWorkspace().id,workspaceId);
  const {batches}=await (await fetch(base+'/api/upload/batches')).json();
  assert.equal(batches.flatMap(batch=>batch.items).find(item=>item.receipt?.id===original.id)?.sent,true);
  const [retained]=app.store.getMessage('advisor',message.id).attachments;
  assert.ok(retained.url.startsWith('/files/courses/'));
  assert.equal(retained.path,moved.path);
  const source='/api/teachers/advisor/messages/'+message.id+'/attachments/0';
  const attach=reopened.locator('[data-message-id="'+message.id+'"]').getByRole('link',{name,exact:true});
  assert.equal(await attach.getAttribute('href'),source);
  await attach.click();
  const downloadLink=reopened.locator('.reader-navigation').getByRole('link',{name:'下载原件',exact:true});
  await downloadLink.waitFor({timeout:6000});
  assert.equal(await downloadLink.getAttribute('href'),source);
  assert.equal(await downloadLink.getAttribute('download'),'');
  assert.equal(await reopened.locator('[data-reader-sheet]').innerText(),'压缩包不在这里预览。');
  const [download]=await Promise.all([reopened.waitForEvent('download'),downloadLink.click()]);
  assert.equal(download.url(),base+source);
  assert.equal(download.suggestedFilename(),name);
  assert.equal(await digest(await download.path()),expected);
  const reader=reopened.getByRole('tabpanel',{name,exact:true});
  assert.deepEqual({
    cite:await reader.getByRole('button',{name:'引用整份文件',exact:true}).isVisible(),
    note:await reader.getByRole('textbox',{name:'我的批注',exact:true}).isVisible(),
    savedNotes:await reader.getByText('本份资料的批注',{exact:true}).isVisible(),
  },{cite:false,note:false,savedNotes:false},'下载专用页不得给出不可用的引用和批注入口');
  assert.equal(await reopened.locator('#attachment-tray').getByText(name,{exact:true}).count(),0);
  assert.deepEqual(unhandled,[]);
});
