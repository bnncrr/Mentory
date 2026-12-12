import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {mkdir,mkdtemp,readFile,readdir,stat,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {zipSync} from 'fflate';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const zipName='课堂资料.zip';
const prompt='把这个压缩包放进练习课，再登记里面的资料。';
const members=Object.fromEntries(Array.from({length:21},(_,index)=>{
  const number=String(index+1).padStart(2,'0');
  return ['讲义 '+number+'.md',Buffer.from('可核对的讲义内容 '+number)];
}));
const memberNames=Object.keys(members);
const zipBytes=Buffer.from(zipSync(members));
const shellQuote=text=>"'"+text.replaceAll("'","'\"'\"'")+"'";

test('浏览器上传 ZIP 后班主任移动原件、按路径登记，原消息仍下载同一份字节',{timeout:90000},async t=>{
  const results=path.resolve('test-results');
  await mkdir(results,{recursive:true});
  const root=await mkdtemp(path.join(results,'file-move-'));
  const errors=[],actions=[];
  let app,course,origin,browser,original,initialStat,moveReceipt,registerReceipt,destination;
  const provider=createServer(async(req,res)=>{
    try{
      if(!req.url.endsWith('/messages'))return res.end('{"data":[{"id":"deepseek-flash"}]}');
      const wire=JSON.parse(Buffer.concat(await Array.fromAsync(req)));
      if(!JSON.stringify(wire.messages).includes(prompt)||!wire.tools?.some(tool=>tool.name==='route_material'))
        return respond(res,{text:'请继续。'});
      const previous=wire.messages.flatMap(row=>row.content??[]).findLast(item=>item.type==='tool_result');
      const step=actions.length;
      const receipt=previous && step!==3 && JSON.parse(typeof previous.content==='string'?previous.content:previous.content[0].text);
      const registration=wire.tools.find(tool=>tool.name==='register_course_materials');
      assert.deepEqual(Object.keys(registration.input_schema.properties).sort(),['collectionId','courseId','workPath']);
      assert.match(JSON.stringify(wire.messages),/逐件用 route_material 移动原件/);
      assert.match(JSON.stringify(wire.messages),/按实际路径登记成果/);
      let reply;
      if(step===0){
        original=app.store.getAdvisorFiles().find(file=>file.name===zipName);
        assert.ok(original);
        initialStat=await stat(original.path);
        reply={tool:'course_directory',input:{query:'练习课'}};
      }else if(step===1){
        assert.notEqual(previous.is_error,true);
        const [entry]=receipt.courses;
        assert.equal(entry.workDir,course.workDir);
        destination=path.join(entry.workDir,'学期讲义');
        reply={tool:'route_material',input:{materialId:original.id,courseId:entry.id}};
      }else if(step===2){
        assert.notEqual(previous.is_error,true);
        moveReceipt=receipt;
        assert.deepEqual([receipt.registered,receipt.skipped,receipt.failed],[1,0,0]);
        assert.deepEqual(app.store.getCourse(course.id).materials.map(file=>file.id),[original.id]);
        assert.deepEqual(app.store.getAdvisorFiles(),[]);
        const python='import pathlib,zipfile,sys\n'
          +'with zipfile.ZipFile(sys.argv[1]) as archive:\n'
          +'    archive.extractall(pathlib.Path(sys.argv[2]))\n';
        reply={tool:'bash',input:{command:'python3 -c '+shellQuote(python)+' '+shellQuote(receipt.path)+' '+shellQuote(destination),
          description:'把讲义解到本课实际目录'}};
      }else if(step===3){
        assert.notEqual(previous.is_error,true);
        reply={tool:'register_course_materials',input:{courseId:course.id,workPath:destination}};
      }else{
        assert.notEqual(previous.is_error,true);
        registerReceipt=receipt;
        assert.deepEqual([receipt.registered,receipt.skipped,receipt.failed],[21,0,0]);
        return respond(res,{text:'原包已移到练习课，登记 21 份资料，跳过 0 份，失败 0 份。'});
      }
      actions.push(reply.tool);
      respond(res,reply);
    }catch(error){
      errors.push(error.stack);
      res.writeHead(400,{'content-type':'application/json'});
      res.end('{"type":"error","error":{"type":"invalid_request_error","message":"file move fixture"}}');
    }
  });
  await new Promise(done=>provider.listen(0,'127.0.0.1',done));
  t.after(async()=>{
    await browser?.close();
    await app?.close();
    provider.closeAllConnections();
    await new Promise(done=>provider.close(done));
  });
  const keyFile=path.join(root,'fixture-key');
  await writeFile(keyFile,'local-file-fixture',{mode:0o600});
  app=await createApp({port:0,previousPort:0,lessonReview:false,mock:false,keyFile,
    dataDir:path.join(root,'workspace'),baseUrl:'http://127.0.0.1:'+provider.address().port,model:'deepseek-flash'});
  origin=await app.listen();
  ({course}=await app.store.createCourse({name:'练习课'}));
  process.env.PLAYWRIGHT_BROWSERS_PATH??=path.resolve('.tools/browsers');
  const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
  browser=await chromium.launch();
  const page=await browser.newPage({acceptDownloads:true});
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(origin+'/#chat/advisor');
  await page.locator('#file-input').setInputFiles({name:zipName,mimeType:'application/zip',buffer:zipBytes});
  await page.locator('#attachment-tray').getByText(zipName).waitFor();
  await page.locator('#message-input').fill(prompt);
  const posted=page.waitForResponse(res=>res.url()===origin+'/api/messages'&&res.request().method()==='POST');
  await page.getByRole('button',{name:'发送消息'}).click();
  const {runId}=await (await posted).json();
  let run;
  for(let i=0;i<500;i++){
    assert.deepEqual(errors,[]);
    run=app.store.getRun(runId);
    if(['complete','error','cancelled','interrupted'].includes(run.status))break;
    await delay(25);
  }
  assert.equal(run.status,'complete',run.error);
  assert.deepEqual(actions,['course_directory','route_material','bash','register_course_materials']);
  const {materials}=app.store.getCourse(course.id);
  assert.equal(materials.find(file=>file.id===original.id)?.path,moveReceipt.path);
  const unpacked=materials.filter(file=>file.id!==original.id);
  assert.deepEqual(unpacked.map(row=>row.name).sort(),memberNames);
  for(const material of unpacked){
    assert.equal(material.sourcePath,path.join(destination,material.name));
    assert.equal(material.path,path.join(course.workDir,'source-collections',material.locations[0].collection,material.name));
    assert.deepEqual(await readFile(material.path),members[material.name]);
  }
  const directoryNames=async dir=>(await readdir(dir,{withFileTypes:true})).filter(entry=>entry.isDirectory()).map(entry=>entry.name).sort();
  const advisorDirs=await directoryNames(app.store.getTeacher('advisor').workDir);
  const courseDirs=await directoryNames(course.workDir);
  assert.deepEqual(advisorDirs,['originals','skills']);
  assert.deepEqual(courseDirs,['boards','extracted','originals','skills','source-collections','teachers','学期讲义']);
  assert.equal((await stat(moveReceipt.path)).ino,initialStat.ino);
  await assert.rejects(stat(original.path),{code:'ENOENT'});
  assert.equal(sha(await readFile(moveReceipt.path)),sha(zipBytes));
  const message=app.store.getMessage('advisor',run.userMessageId);
  const messageRow=page.locator('[data-message-id="'+message.id+'"]');
  const link=messageRow.getByRole('link',{name:zipName,exact:true});
  const url=await link.getAttribute('href');
  assert.equal(url,'/api/teachers/advisor/messages/'+encodeURIComponent(message.id)+'/attachments/0');
  const [preview]=await Promise.all([
    page.waitForResponse(response=>new URL(response.url()).pathname===url+'/page'),
    link.click(),
  ]);
  assert.equal(preview.status(),200);
  const openOriginal=page.locator('.reader-navigation').getByRole('link',{name:/打开原件/});
  assert.equal(await openOriginal.getAttribute('href'),url);
  const [download]=await Promise.all([page.waitForEvent('download'),openOriginal.click()]);
  assert.equal(download.url(),origin+url);
  assert.equal(download.suggestedFilename(),zipName);
  assert.equal(sha(await readFile(await download.path())),sha(zipBytes));
  const opened=await page.request.get(origin+url);
  assert.equal(opened.status(),200);
  assert.equal(opened.headers()['content-type'],'application/zip');
  assert.match(opened.headers()['content-disposition'],/^attachment;/);
  assert.equal(sha(await opened.body()),sha(zipBytes));
  const forced=await page.request.get(origin+url+'?download=1');
  assert.equal(forced.status(),200);
  assert.equal(forced.headers()['content-type'],'application/octet-stream');
  assert.match(forced.headers()['content-disposition'],/^attachment;/);
  assert.equal(sha(await forced.body()),sha(zipBytes));
  await page.getByText('原包已移到练习课，登记 21 份资料，跳过 0 份，失败 0 份。',{exact:true}).waitFor();
  assert.doesNotMatch(await page.locator('#messages').innerText(),/尚未完成|没有找到要登记|无法进入|No such file or directory|待归课/);
  await page.screenshot({path:path.join(root,'original-message.png')});
  await page.goto(origin+'/#files/'+encodeURIComponent(course.id));
  await page.locator('[data-lib-dir]').filter({hasText:'学期讲义'}).click();
  for(const name of memberNames)await page.getByRole('button',{name,exact:true}).waitFor();
  assert.doesNotMatch(await page.locator('#content-view').innerText(),/待归课|待确认归属/);
  assert.equal(await page.getByRole('button',{name:zipName,exact:true}).count(),0);
  await page.screenshot({path:path.join(root,'course-files.png')});
  await page.goto(origin+'/#files/advisor');
  await page.getByRole('heading',{name:/班主任文件/}).waitFor();
  assert.doesNotMatch(await page.locator('#content-view').innerText(),/待归课|待确认归属|课堂资料.zip/);
  assert.deepEqual(errors,[]);
  await writeFile(path.join(root,'result.json'),JSON.stringify({bytes:zipBytes.length,sha256:sha(zipBytes),
    sameInode:true,actions,advisorDirs,courseDirs,registered:registerReceipt.registered,skipped:registerReceipt.skipped,
    failed:registerReceipt.failed,materials:materials.map(row=>row.name),originalUrl:url,previewHttp:preview.status(),http:opened.status(),
    downloadHttp:forced.status(),downloadFilename:download.suggestedFilename()},null,2)+'\n');
  console.log(path.join(root,'result.json'));
});
