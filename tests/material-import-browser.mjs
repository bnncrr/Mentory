import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
import {createApp} from '../server/app.mjs';
import {archiveCollection} from '../server/source-collections.mjs';
import {materialPdf} from './fixtures/material-pdf.mjs';

const root=path.resolve('.');
process.env.PLAYWRIGHT_BROWSERS_PATH=path.join(root,'.tools/browsers');
const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const destination=path.join(root,'test-results');
await fs.mkdir(destination,{recursive:true});
const dir=await fs.mkdtemp(path.join(destination,'material-import-'));
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const result={ok:false,startedAt:new Date().toISOString(),build:hash(await fs.readFile(path.join(root,'public/app.js'))),requests:[],checks:{}};
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
function observed(promise,label) {
  const signal=AbortSignal.timeout(15000);
  return Promise.race([promise,new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(new Error(label)),{once:true}))]);
}
const pdf=materialPdf(['A short cover.', 'Second page: verify the physical page.']);
const scan=materialPdf([null]);
const original=Buffer.from('正文应立即出现在资料索引'), conflict=Buffer.from('同名文件重试后也应归档');
const payload=(name,buffer,mimeType='text/plain')=>({name,mimeType,buffer});
const allowed=path.join(dir,'allowed'), source=path.join(allowed,'notes'), outside=path.join(dir,'outside');
let browser,app;
try {
  await fs.mkdir(path.join(source,'assets'),{recursive:true});
  await fs.mkdir(outside);
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jhFEAAAAASUVORK5CYII=','base64');
  const directoryFiles=new Map([
    ['导言.md',Buffer.from('可以检索的目录正文\n\n![图例](assets/图例.png)')],['导言副本.md',Buffer.from('可以检索的目录正文\n\n![图例](assets/图例.png)')],
    ['文字.pdf',pdf],['图片扫描.pdf',scan],['原图.png',image],['assets/图例.png',image],
    ['AGENTS.md',Buffer.from('合成源目录说明')],
  ]);
  for(const [relative,bytes] of directoryFiles)await fs.writeFile(path.join(source,relative),bytes);
  app=await createApp({port:0,mock:true,dataDir:path.join(dir,'data')});
  const url=await app.listen();
  browser=await chromium.launch({headless:true});
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  page.setDefaultTimeout(12000);
  const pageErrors=[];
  page.on('pageerror',error=>pageErrors.push(error.message));
  const get=async endpoint=>{
    const response=await page.request.get(url+endpoint);
    assert.equal(response.status(),200);
    return response.json();
  };
  const post=async(endpoint,data)=>{
    const response=await page.request.post(url+endpoint,{data});
    assert.ok(response.ok(),await response.text());
    return response.json();
  };
  const {workspace}=await get('/api/state');
  result.workspaceId=workspace.id;
  const {course:a}=await post('/api/courses',{name:'声音统计'});
  const {course:b}=await post('/api/courses',{name:'河流记录'});
  const library=page.getByRole('navigation',{name:'资料位置'});
  const openPlace=id=>library.locator('[data-lib-scope="'+id+'"]').click();
  const history=page.locator('#upload-history');
  const batchSection=id=>page.locator('[data-upload-batch="'+id+'"]');
  const rows=section=>section.locator('[data-upload-item]');
  const openHistory=async()=>{await history.click();await page.getByRole('heading',{name:'资料导入',exact:true}).waitFor();};
  const closeHistory=()=>page.getByRole('button',{name:'关闭窗口',exact:true}).click();
  async function selectFiles(button,files) {
    const chooser=page.waitForEvent('filechooser');
    await button.click();
    await (await chooser).setFiles(files);
  }
  const choose=files=>selectFiles(page.getByRole('button',{name:'上传文件',exact:true}),files);
  const uploadRoute=address=>address.origin===url&&address.pathname==='/api/upload';
  const firstCommitted=deferred(), releaseFirst=deferred(), cancelCommitted=deferred(), releaseCancelled=deferred();
  const waitingForSwitch=deferred(), releaseSwitch=deferred(), switchedResponse=deferred();
  const lost=new Set(['正文.pdf','取消前已保存.txt']);
  await page.route(uploadRoute,async route=>{
    const {batchId,itemId,name}=Object.fromEntries(new URL(route.request().url()).searchParams);
    const headers=await route.request().allHeaders();
    result.requests.push({batchId,itemId,workspaceId:headers['x-mentory-workspace'],name});
    if(name==='切换时等待.txt'){
      waitingForSwitch.resolve({batchId,itemId,workspaceId:headers['x-mentory-workspace']});
      await releaseSwitch.promise;
      try{
        const response=await route.fetch({maxRetries:0});
        switchedResponse.resolve({status:response.status(),body:await response.json(),workspaceId:response.headers()['x-mentory-workspace']});
        await route.fulfill({response});
      }catch(error){switchedResponse.resolve({error:error.message});await route.abort().catch(()=>{});}
      return;
    }
    if (name==='权限失效.txt') {
      await route.fulfill({status:403,json:{code:'UPLOAD_TARGET_UNAVAILABLE',error:'原导入位置暂时不可用'}});
      return;
    }
    if (name==='附件回执.md') {
      const response=await route.fetch();
      assert.equal(response.status(),200);
      await route.abort('failed');
      return;
    }
    if (!lost.delete(name)) {await route.continue();return;}
    const res=await route.fetch();
    const receipt=await res.json();
    const isFirst=name==='正文.pdf';
    (isFirst?firstCommitted:cancelCommitted).resolve({status:res.status(),receipt,batchId,itemId});
    await (isFirst?releaseFirst:releaseCancelled).promise;
    await route.abort('failed').catch(()=>{});
  });
  await page.goto(url+'/#chat/'+a.teacherId);
  await page.locator('#files-nav').click();
  await openPlace(a.id);
  await choose([payload('正文.pdf',pdf,'application/pdf'),payload('AGENTS.md',Buffer.from('保留文件')),
    payload('后续.txt',original),payload('另一份.pdf',pdf,'application/pdf'),payload('扫描.pdf',scan,'application/pdf'),
    payload('后续.txt',conflict)]);
  const committed=await observed(firstCommitted.promise,'首项上传未到达提交边界');
  assert.equal(committed.status,200);
  assert.equal(committed.receipt.sha256,hash(pdf));
  await openPlace(b.id);
  releaseFirst.resolve();

  await openHistory();
  const section=batchSection(committed.batchId);
  await section.getByRole('button',{name:'重新选择未完成的文件'}).waitFor();
  assert.deepEqual(await rows(section).evaluateAll(nodes=>nodes.map(node=>node.dataset.status)),
    ['stored','failed','stored','duplicate','stored','failed']);
  const saved=await get('/api/upload/batches/'+committed.batchId);
  assert.equal(saved.target.courseId,a.id);
  assert.equal(saved.target.folder,'');
  assert.equal(saved.items[3].receipt.id,saved.items[0].receipt.id);
  assert.equal(saved.items[4].receipt.extraction,'scanned-pdf');
  assert.equal(saved.items[0].receipt.extraction,'searchable');
  assert.equal((await get('/api/courses/'+b.id)).materials.length,0);
  const secondPage=await get('/api/materials/page?'+new URLSearchParams({courseId:a.id,id:committed.receipt.id,page:2}));
  assert.match(secondPage.text,/Second page: verify the physical page/);
  for (const file of [saved.items[0],saved.items[2],saved.items[4]]) {
    const res=await page.request.get(url+file.receipt.url);
    assert.equal(res.status(),200);
    assert.equal(hash(await res.body()),file.sha256);
  }
  const index=await page.request.get(url+'/files/courses/'+encodeURIComponent(a.id)+'/INDEX.md');
  assert.equal(index.status(),200);
  assert.match(await index.text(),/正文\.pdf[\s\S]*扫描\.pdf|扫描\.pdf[\s\S]*正文\.pdf/);
  result.checks.initial={batchId:saved.id,itemIds:saved.items.map(item=>item.id),statuses:saved.items.map(item=>item.status),
    materialIds:saved.items.flatMap(item=>item.receipt?[item.receipt.id]:[]),hashes:saved.items.map(item=>item.sha256),
    page:2,committedBeforeLostResponse:true,otherCourseFiles:0};

  await page.reload();
  await openHistory();
  const retry=()=>batchSection(saved.id).getByRole('button',{name:'重新选择未完成的文件'});
  const requestsBefore=result.requests.length;
  const wrong=Buffer.from(conflict);wrong[0]^=1;
  await selectFiles(retry(),[payload('后续.txt',wrong),payload('正文.pdf',pdf,'application/pdf')]);
  await page.getByRole('status').filter({hasText:'没有选中与清单一致'}).waitFor();
  assert.equal(result.requests.length,requestsBefore);
  await closeHistory();
  await openPlace(a.id);
  await page.getByRole('button',{name:'管理 后续.txt',exact:true}).click();
  await page.getByLabel('文件名',{exact:true}).fill('已归档.txt');
  await page.getByRole('button',{name:'保存名称',exact:true}).click();
  await page.locator('#modal').waitFor({state:'hidden'});
  await openPlace(b.id);
  await openHistory();
  await selectFiles(retry(),[payload('后续.txt',conflict),payload('正文.pdf',pdf,'application/pdf')]);
  await batchSection(saved.id).locator('[data-upload-item="'+saved.items[5].id+'"][data-status="stored"]').waitFor();
  assert.deepEqual(result.requests.slice(requestsBefore).map(request=>request.itemId),[saved.items[5].id]);
  assert.equal((await get('/api/courses/'+b.id)).materials.length,0);
  result.checks.retry={itemIds:result.requests.slice(requestsBefore).map(request=>request.itemId),wrongBytesSent:0};

  await closeHistory();
  await openPlace(a.id);
  await choose([payload('取消前已保存.txt',Buffer.from('当前项')),payload('取消后仍等待.txt',Buffer.from('下一项'))]);
  const cancelled=await observed(cancelCommitted.promise,'取消用上传未到达提交边界');
  assert.equal(cancelled.status,200);
  await openHistory();
  await batchSection(cancelled.batchId).getByRole('button',{name:'停止上传'}).click();
  releaseCancelled.resolve();
  await batchSection(cancelled.batchId).getByRole('button',{name:'重新选择未完成的文件'}).waitFor();
  const stopped=await get('/api/upload/batches/'+cancelled.batchId);
  assert.deepEqual(stopped.items.map(item=>item.status),['stored','waiting']);
  assert.deepEqual(result.requests.filter(item=>item.batchId===stopped.id).map(item=>item.itemId),[stopped.items[0].id]);
  await closeHistory();
  await choose([payload('权限失效.txt',Buffer.from('权限前项')),payload('权限恢复后继续.txt',Buffer.from('权限后项'))]);
  await page.getByRole('status').filter({hasText:'待处理 2'}).waitFor();
  const permission=(await get('/api/upload/batches')).batches[0];
  assert.deepEqual(permission.items.map(item=>item.status),['waiting','waiting']);
  assert.deepEqual(result.requests.filter(item=>item.batchId===permission.id).map(item=>item.itemId),[permission.items[0].id]);
  result.checks.stop={cancelled:{batchId:stopped.id,waiting:stopped.items[1].id},
    permission:{batchId:permission.id,waiting:permission.items.map(item=>item.id)}};

  await page.locator('[data-teacher="advisor"]').click();
  await page.locator('#attach-button').click();
  const uploadChoice=page.getByText('上传附件',{exact:true});
  const attachment=Buffer.from('在同一班主任输入框恢复一次');
  await selectFiles(uploadChoice,[payload('附件回执.md',attachment,'text/markdown')]);
  const chip=page.locator('#attachment-tray .attachment-chip');
  await chip.filter({hasText:'附件回执.md'}).waitFor();
  assert.equal(await chip.count(),1);
  await page.getByLabel('给老师发消息').fill('请先把资料留在班主任空间。');
  const sent=page.waitForResponse(response=>response.url()===url+'/api/messages' && response.request().method()==='POST');
  await page.getByRole('button',{name:'发送消息'}).click();
  const {message}=await (await sent).json();
  assert.equal(message.attachments.length,1);
  await page.locator('#message-input:enabled').waitFor();
  await page.reload();
  await openHistory();
  const attachmentBatch=(await get('/api/upload/batches')).batches.find(batch=>batch.items.some(item=>item.name==='附件回执.md'));
  assert.equal(attachmentBatch.items[0].status,'stored');
  assert.equal(attachmentBatch.items[0].receipt.id,message.attachments[0].id);
  await closeHistory();
  assert.equal(await chip.count(),0);
  result.checks.attachment={batchId:attachmentBatch.id,messageId:message.id,materialId:message.attachments[0].id,draftAfterSend:0};

  await post('/api/materials/route',{materialId:message.attachments[0].id,courseId:a.id});
  await openHistory();
  assert.doesNotMatch(await batchSection(attachmentBatch.id).getByRole('status').innerText(),/待归课/);
  const routed=(await get('/api/upload/batches/'+attachmentBatch.id)).items[0];
  assert.deepEqual([routed.status,routed.receipt],['stored',attachmentBatch.items[0].receipt]);
  await closeHistory();
  assert.equal(await chip.count(),0);

  await page.locator('#files-nav').click();
  await openPlace(b.id);
  await page.locator('[data-new-dir]').click();
  const folder='盘点归档';
  await page.getByLabel('文件夹名称').fill(folder);
  await page.getByRole('button',{name:'创建文件夹',exact:true}).click();
  await page.locator('[data-course-upload][data-folder="'+folder+'"]').waitFor();
  assert.equal(await page.locator('[data-lib-folder], [data-lib-import], [data-lib-directory]').count(),0);
  assert.equal(await page.getByRole('button',{name:'扫描本课资料'}).count(),1);
  const forbidden=await page.request.post(url+'/api/materials/import-directory',{data:{directory:outside,courseId:b.id}});
  assert.equal(forbidden.status(),410);
  assert.equal((await forbidden.json()).code,'PATH_IMPORT_RETIRED');
  const input={courseId:b.id,folder,directory:source};
  const preview=await archiveCollection(app.store,{...input,preview:true});
  assert.deepEqual([preview.newDocuments,preview.duplicateDocuments,preview.assets,preview.skipped],[6,0,1,0]);
  await fs.writeFile(path.join(source,'~$temporary.md'),'合成临时项');
  await assert.rejects(archiveCollection(app.store,{...input,expectedFingerprint:preview.previewFingerprint}),{code:'IMPORT_SOURCE_CHANGED'});
  assert.equal((await get('/api/courses/'+b.id)).materials.length,0);
  const updated=await archiveCollection(app.store,{...input,preview:true});
  assert.notEqual(updated.previewFingerprint,preview.previewFingerprint);
  const completed=await archiveCollection(app.store,{...input,expectedFingerprint:updated.previewFingerprint});
  assert.deepEqual([completed.newDocuments,completed.duplicateDocuments,completed.skipped,completed.assets,
    completed.searchable,completed.scannedPdfs,completed.otherWithoutText],[6,0,1,1,4,1,1]);
  const archiveId=completed.id;
  const destinationCourse=await get('/api/courses/'+b.id);
  assert.equal(destinationCourse.collectionParents[archiveId],folder);
  const hashes=[];
  for(const [relative,bytes] of directoryFiles){
    const digest=hash(bytes);
    assert.equal(hash(await fs.readFile(path.join(source,relative))),digest);
    const served=await page.request.get(url+'/files/courses/'+encodeURIComponent(b.id)+'/source-collections/'+archiveId+'/'+relative.split('/').map(encodeURIComponent).join('/'));
    assert.equal(served.status(),200);
    assert.equal(hash(await served.body()),digest);
    hashes.push(digest);
  }
  result.checks.directory={courseId:b.id,folder,archiveId,sourceChanged:409,forbidden:forbidden.status(),hashes};

  // Keep native EventSource reconnects from replacing the tab before the real
  // stale upload receives its workspace-conflict response.
  await page.route(url+'/api/events',route=>route.fulfill({status:204}));
  await page.reload();
  await openPlace(a.id);
  const firstBytes=Buffer.from('同地址切换前已提交');
  const names=['切换前已保存.txt','切换时等待.txt','切换后不发送.txt'];
  try{
    await choose([payload(names[0],firstBytes),payload(names[1],Buffer.from('等待旧请求')),payload(names[2],Buffer.from('尚未发送'))]);
    const waiting=await observed(waitingForSwitch.promise,'第二个文件未到达浏览器请求边界');
    assert.equal(waiting.workspaceId,workspace.id);
    const before=await get('/api/upload/batches/'+waiting.batchId);
    assert.deepEqual(before.items.map(item=>item.status),['stored','waiting','waiting']);
    assert.equal(before.items[0].receipt.sha256,hash(firstBytes));
    assert.equal(waiting.itemId,before.items[1].id);
    const oldStore=app.store;
    await app.close();
    app=undefined;
    app=await createApp({port:Number(new URL(url).port),mock:true,dataDir:path.join(dir,'replacement-data')});
    assert.equal(await app.listen(),url);
    const replacement=(await get('/api/state')).workspace.id;
    assert.notEqual(replacement,workspace.id);
    releaseSwitch.resolve();
    const rejection=await observed(switchedResponse.promise,'新空间未返回真实工作区冲突');
    assert.deepEqual([rejection.status,rejection.body?.code,rejection.workspaceId],[409,'WORKSPACE_CHANGED',replacement]);
    await page.waitForURL(url+'/');
    await page.getByRole('heading',{name:'开始安排学习',exact:true}).waitFor();
    await history.waitFor({state:'hidden'});
    assert.equal(await chip.count(),0);
    assert.deepEqual((await get('/api/upload/batches')).batches,[]);
    const empty=await get('/api/state');
    assert.deepEqual([empty.workspace.id,empty.courses.length,empty.advisorFiles.length],[replacement,0,0]);
    assert.deepEqual(oldStore.getMaterialUploadBatch(waiting.batchId),before);
    assert.deepEqual(result.requests.filter(item=>item.batchId===waiting.batchId).map(item=>item.name),names.slice(0,2));
    result.checks.workspaceSwitch={workspaceId:workspace.id,replacement,batchId:waiting.batchId,status:rejection.status,
      committedItemId:before.items[0].id,rejectedItemId:waiting.itemId,notSentItemId:before.items[2].id};
  }finally{releaseSwitch.resolve();}
  assert.ok(result.requests.every(item=>item.workspaceId===workspace.id));
  assert.deepEqual(pageErrors,[]);
  result.ok=true;
} catch(error) {
  result.error=error.code || error.name;
  throw error;
} finally {
  result.finishedAt=new Date().toISOString();
  result.exitCode=result.ok?0:1;
  await browser?.close();
  await app?.close();
  await fs.writeFile(path.join(dir,'summary.json'),JSON.stringify(result,null,2)+'\n');
  console.log(path.join(dir,'summary.json'));
}
