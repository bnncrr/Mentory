import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {mkdir,mkdtemp,readFile,rename,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';
import {openCourseTeacher} from './fixtures/course-space.mjs';

const inputText='fixture-source-84153';
const inputName='群内参考.txt';
const paper='随堂卷.pdf';
const question='请先核对资料，再请另一位老师出一份卷子，发在这个群里。';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const tool=(tool,input)=>({tool,input});
const receipt=(request)=>{
  const result=request.messages.flatMap(row=>row.content??[]).findLast(item=>item.type==='tool_result');
  return result && {error:result.is_error===true,text:JSON.stringify(result.content)};
};

function makePdf(){
  const page='BT /F1 18 Tf 40 720 Td (Question sheet 84153) Tj ET';
  const objects=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length '+Buffer.byteLength(page)+' >>\nstream\n'+page+'\nendstream',
  ];
  let source='%PDF-1.4\n';
  const offsets=objects.map((value,index)=>{
    const offset=source.length;
    source+=(index+1)+' 0 obj\n'+value+'\nendobj\n';
    return offset;
  });
  const xref=source.length;
  return source+'xref\n0 6\n0000000000 65535 f \n'+offsets.map(offset=>String(offset).padStart(10,'0')+' 00000 n \n').join('')+
    'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n'+xref+'\n%%EOF\n';
}

test('浏览器群附件贯通老师接力、原生交付、重试、名册与原件校验',{timeout:120000},async t=>{
  const results=path.resolve('test-results');
  await mkdir(results,{recursive:true});
  const root=await mkdtemp(path.join(results,'group-delivery-'));
  const keyFile=path.join(root,'fixture-key');
  await writeFile(keyFile,'local-group-fixture',{mode:0o600});
  const pdf=makePdf(),faults=[],steps=[],checks={};
  let app,group,other,first,second,third,fourth,generated,forwardFile,forwardRoom,forwardStep=0,foreignPath;
  const counts=new Map();
  const model=createServer(async(req,res)=>{
    try{
      if(!req.url.endsWith('/messages'))return res.end('{"data":[{"id":"deepseek-flash"}]}');
      const request=JSON.parse(Buffer.concat(await Array.fromAsync(req)));
      const instructions=JSON.stringify(request.system), conversation=JSON.stringify(request.messages);
      const system=instructions+'\n'+conversation;
      const offered=new Set(request.tools?.map(row=>row.name));
      if(offered.has('course_groups') && conversation.includes('转发验收')){
        if(forwardStep++===0)return respond(res,tool('course_groups',{action:'post',groupId:other.id,attachmentIds:[forwardFile.id]}));
        if(forwardStep===2){
          assert.equal(receipt(request)?.error,true);
          checks.wrongGroup=true;
          return respond(res,tool('course_groups',{action:'post',groupId:forwardRoom.id,attachmentIds:['foreign-file']}));
        }
        if(forwardStep===3){
          assert.equal(receipt(request)?.error,true);
          checks.wrongSource=true;
          return respond(res,tool('course_groups',{action:'post',groupId:forwardRoom.id,attachmentIds:[forwardFile.id,forwardFile.id]}));
        }
        if(forwardStep===4){
          assert.equal(receipt(request)?.error,false);
          return respond(res,tool('course_groups',{action:'post',groupId:forwardRoom.id,attachmentIds:[forwardFile.id]}));
        }
        assert.equal(receipt(request)?.error,false);
        return respond(res,{text:'原附件已转发。'});
      }
      const author=[first,second,third,fourth].find(teacher=>teacher && system.includes('你是'+teacher.name+'。'))?.name;
      if(!author){
        if(conversation.includes(question))throw Error(JSON.stringify({identities:[...system.matchAll(/你是([^。]{1,70})。/g)].map(m=>m[1]),groups:[...system.matchAll(/这是学生的课程群《([^》]+)》/g)].map(m=>m[1]),tools:[...offered]}));
        return respond(res,{text:'课堂'});
      }
      const room=/这是学生的课程群《([^》]+)》/.exec(system)?.[1];
      if(room===forwardRoom.name)return respond(res,{text:'[PASS]'});
      if(room===other.name){
        if(!conversation.includes('越界核对'))return respond(res,{text:'[PASS]'});
        const key='outside:'+author;
        const index=counts.get(key)??0;
        counts.set(key,index+1);
        if(!index){
          assert.ok(!conversation.includes(paper),'非成员未收到另一群的附件上下文');
          return respond(res,tool('read',{file_path:foreignPath}));
        }
        assert.equal(receipt(request)?.error,true);
        checks[author===second.name?'removedMember':'nonMember']=true;
        return respond(res,{text:'本群未获授权读取那份文件。'});
      }
      if(!conversation.includes(question))return respond(res,{text:'[PASS]'});
      const step=counts.get(author)??0;
      counts.set(author,step+1);
      steps.push([author,step]);
      for(const name of ['read','write','bash','deliver_file','present'])assert.ok(offered.has(name),name);
      assert.ok(!offered.has('course_material_index'));
      if(author===first.name){
        const upload=app.store.getMessages(group.id).find(message=>message.role==='user')?.attachments[0];
        assert.equal(upload?.name,inputName);
        assert.ok(conversation.includes(inputName));
        if(step===0)return respond(res,tool('bash',{command:'exit 23',description:'试行核对资料'}));
        if(step===1){
          assert.match(receipt(request)?.text??'',/\[exit code: 23\]/);
          checks.firstCommandFailed=true;
          return respond(res,tool('read',{file_path:upload.path}));
        }
        assert.equal(receipt(request)?.error,false,receipt(request)?.text);
        assert.match(receipt(request).text,new RegExp(inputText));
        const active=app.store.getTeacher(second.id).runtimeBotId;
        assert.ok(active);
        const mention=/课程成员-[a-f\d]{24}/g;
        const names=[...new Set([...system.matchAll(mention)].map(match=>match[0]))];
        const own='课程成员-'+sha(first.id).slice(0,24);
        const peer=names.find(name=>name!==own);
        assert.ok(peer);
        return respond(res,{text:'我读到了参考资料。@'+peer+' 请制作并交付卷子。'});
      }
      assert.equal(author,second.name);
      if(step===0)return respond(res,tool('write',{file_path:'make-paper.py',content:
        'from pathlib import Path\nfrom base64 import b64decode\nPath('+JSON.stringify(paper)+').write_bytes(b64decode('+JSON.stringify(Buffer.from(pdf).toString('base64'))+'))\n'}));
      if(step===1){
        assert.equal(receipt(request)?.error,false,receipt(request)?.text);
        return respond(res,tool('bash',{command:'python3 make-paper.py',description:'生成本轮卷子'}));
      }
      if(step===2){
        assert.equal(receipt(request)?.error,false,receipt(request)?.text);
        return respond(res,tool('present',{files:[{path:paper}]}));
      }
      if(step===3){
        assert.equal(receipt(request)?.error,false,receipt(request)?.text);
        res.writeHead(400,{'content-type':'application/json'});
        return res.end('{"type":"error","error":{"type":"invalid_request_error","message":"fixture: interrupted after publishing"}}');
      }
      if(step===4)return respond(res,tool('deliver_file',{path:paper}));
      assert.equal(receipt(request)?.error,false,receipt(request)?.text);
      return respond(res,{text:'卷子已交付，可以从群消息打开。'});
    }catch(error){
      faults.push(error.stack);
      res.writeHead(400,{'content-type':'application/json'});
      res.end('{"type":"error","error":{"type":"invalid_request_error","message":"group delivery fixture"}}');
    }
  });
  await new Promise(done=>model.listen(0,'127.0.0.1',done));
  let browser;
  t.after(async()=>{
    await browser?.close();
    await app?.close();
    model.closeAllConnections();
    await new Promise(done=>model.close(done));
  });
  const config={dataDir:path.join(root,'workspace'),lessonReview:false,port:0,mock:false,keyFile,
    baseUrl:'http://127.0.0.1:'+model.address().port,model:'deepseek-flash'};
  app=await createApp(config);
  await app.store.updateConfig({agentAccess:'course-only'});
  const origin=await app.listen();
  const {course,teacher}=await app.store.createCourse({name:'群附件验收',teacherName:'资料老师'});
  first=teacher;
  second=await app.store.addCourseTeacher(course.id,{name:'出卷老师'});
  third=await app.store.addCourseTeacher(course.id,{name:'另组老师'});
  fourth=await app.store.addCourseTeacher(course.id,{name:'旁听老师'});
  group=await app.store.createGroup(course.id,{name:'共同备课',teacherIds:[first.id,second.id]});
  other=await app.store.createGroup(course.id,{name:'范围核对',teacherIds:[third.id,second.id,fourth.id]});
  forwardRoom=await app.store.createGroup(course.id,{name:'班主任转发',teacherIds:[third.id,fourth.id]});
  const api=async(route,input,method='POST')=>{
    const res=await fetch(origin+route,input===undefined?undefined:{method,headers:{'content-type':'application/json'},body:JSON.stringify(input)});
    const value=await res.json();
    assert.ok(res.ok,JSON.stringify(value));
    return value;
  };
  const wait=async(probe)=>{
    for(let i=0;i<500;i++){
      assert.deepEqual(faults,[]);
      const value=probe();
      if(value)return value;
      await delay(30);
    }
    assert.fail('未等到群轮次结果');
  };
  const terminal=id=>wait(()=>{
    const run=app.store.getRun(id);
    return ['complete','error','interrupted','cancelled'].includes(run?.status) && run;
  });
  const send=(teacherId,text,extra={})=>api('/api/messages',{teacherId,text,requestId:randomUUID(),...extra});
  process.env.PLAYWRIGHT_BROWSERS_PATH??=path.resolve('.tools/browsers');
  const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
  browser=await chromium.launch();
  const page=await browser.newPage({acceptDownloads:true,viewport:{width:1240,height:840}});
  const pageErrors=[];
  page.on('pageerror',error=>pageErrors.push(error.message));
  await page.goto(origin);
  await openCourseTeacher(page,course,group.id);
  await page.locator('#file-input').setInputFiles({name:inputName,mimeType:'text/plain',buffer:Buffer.from(inputText)});
  await page.locator('#attachment-tray').getByText(inputName).waitFor();
  await page.locator('#message-input').fill(question);
  const posting=page.waitForResponse(res=>res.url()===origin+'/api/messages'&&res.request().method()==='POST');
  await page.getByRole('button',{name:'发送消息'}).click();
  const {runId}=await (await posting).json();
  assert.equal((await terminal(runId)).status,'error',JSON.stringify({steps,faults,checks}));
  assert.equal(checks.firstCommandFailed,true);
  const publicReply=app.store.getMessages(group.id).find(row=>row.authorTeacherId===first.id&&row.role==='assistant');
  assert.equal(publicReply?.text,'我读到了参考资料。@'+second.name+' 请制作并交付卷子。');
  const firstArticle=page.locator('[data-message-id="'+publicReply.id+'"]');
  await firstArticle.getByText(publicReply.text,{exact:true}).waitFor();
  const output=()=>app.store.getMessages(group.id).filter(row=>row.role==='assistant'&&row.attachments?.some(file=>file.name===paper));
  assert.equal(output().length,1);
  assert.equal(output()[0].text,'');
  assert.equal(output()[0].authorTeacherId,second.id);
  const {runId:retry}=await api('/api/runs/'+runId+'/retry',{});
  const finished=await terminal(retry);
  assert.equal(finished.status,'complete',finished.error);
  assert.equal(output().length,1);
  const [{id:messageId,attachments:[attachment]}]=output();
  foreignPath=attachment.path;
  generated=path.join(config.dataDir,'harness','room-work',group.id,paper);
  const actual=await readFile(generated);
  assert.deepEqual(actual,Buffer.from(pdf));
  assert.equal(attachment.sha256,sha(actual));
  const article=page.locator('[data-message-id="'+messageId+'"]');
  await article.getByText(second.name,{exact:true}).waitFor();
  const openLink=article.getByRole('link',{name:paper,exact:true});
  const openResponse=page.context().waitForEvent('response',{predicate:res=>res.url().endsWith('/attachments/0')});
  await openLink.click();
  const opened=await openResponse;
  assert.equal(opened.status(),200);
  assert.equal(opened.headers()['content-type'],'application/pdf');
  assert.equal(Number(opened.headers()['content-length']),actual.length);
  assert.match(opened.headers()['content-disposition'],/^inline/);
  const downloading=page.waitForEvent('download');
  await article.getByRole('link',{name:'下载 '+paper}).click();
  const download=await downloading;
  assert.equal(download.suggestedFilename(),paper);
  assert.equal(sha(await readFile(await download.path())),sha(actual));
  const fileUrl=await openLink.getAttribute('href');
  const range=await fetch(origin+fileUrl,{headers:{range:'bytes=0-7'}});
  assert.equal(range.status,206);
  assert.equal(await range.text(),'%PDF-1.4');
  assert.equal((await fetch(origin+fileUrl.replace(group.id,other.id))).status,404);
  assert.equal((await fetch(origin+'/files/'+path.relative(config.dataDir,foreignPath))).status,404);
  const {files}=await api('/api/courses/'+course.id);
  assert.deepEqual(files.map(file=>file.name),[inputName]);
  await page.screenshot({path:path.join(root,'group-delivery.png')});

  await api('/api/courses/'+course.id+'/groups/'+group.id,{name:group.name,teacherIds:[first.id,third.id]},'PATCH');
  const {runId:outside}=await send(other.id,'越界核对');
  assert.equal((await terminal(outside)).status,'complete');
  assert.equal(checks.nonMember,true);
  const {runId:removed}=await send(other.id,'越界核对：请被移出的老师读取旧卷。',{groupTarget:{mode:'named',ids:[second.id]}});
  assert.equal((await terminal(removed)).status,'complete');
  assert.equal(checks.removedMember,true);
  const denied=await fetch(origin+'/api/messages',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({teacherId:group.id,text:'请发旧卷',groupTarget:{mode:'named',ids:[second.id]}})});
  assert.equal(denied.status,400);
  assert.equal(sha(Buffer.from(await (await fetch(origin+fileUrl)).arrayBuffer())),sha(actual));
  await page.reload();
  await firstArticle.getByText(publicReply.text,{exact:true}).waitFor();
  await page.locator('[data-message-id="'+messageId+'"]').getByRole('link',{name:paper,exact:true}).waitFor();

  const forwardBytes=Buffer.from('advisor-attachment');
  const batchId=randomUUID(),itemId=randomUUID(),forwardName='转发资料.txt';
  await api('/api/upload/batches',{id:batchId,workspaceId:app.store.getWorkspace().id,courseId:null,teacherId:'advisor',
    attach:true,contact:'advisor',streaming:true,items:[{id:itemId,name:forwardName,size:forwardBytes.length,sha256:sha(forwardBytes)}]});
  const upload=await fetch(origin+'/api/upload?'+new URLSearchParams({batchId,itemId,name:forwardName}),{method:'POST',
    headers:{'content-type':'application/octet-stream'},body:forwardBytes});
  forwardFile=await upload.json();
  assert.equal(upload.status,200,JSON.stringify(forwardFile));
  const {runId:forward}=await send('advisor','转发验收：请把这份附件单独发到班主任转发群。',{
    attachments:[forwardFile.id],contextReferences:[{type:'group',id:forwardRoom.id}],
  });
  assert.equal((await terminal(forward)).status,'complete');
  const forwarded=await wait(()=>{
    const messages=app.store.getMessages(forwardRoom.id).filter(row=>row.source?.kind==='advisor-post');
    return messages.length && messages;
  });
  assert.equal(forwarded.length,1);
  assert.equal(forwarded[0].text,'');
  assert.equal(forwarded[0].attachments[0].id,forwardFile.id);
  assert.equal(forwarded[0].attachments[0].path,app.store.getAdvisorMaterial(forwardFile.id).path);
  assert.equal(await (await fetch(origin+'/api/teachers/'+forwardRoom.id+'/messages/'+forwarded[0].id+'/attachments/0')).text(),'advisor-attachment');
  assert.equal(checks.wrongGroup,true);
  assert.equal(checks.wrongSource,true);
  await rename(foreignPath,foreignPath+'.fixture-original');
  try{
    await writeFile(foreignPath,'changed bytes');
    const changed=await fetch(origin+fileUrl);
    assert.equal(changed.status,409);
    assert.equal((await changed.json()).code,'ORIGINAL_ATTACHMENT_UNAVAILABLE');
  }finally{
    await rename(foreignPath+'.fixture-original',foreignPath);
  }
  assert.deepEqual(faults,[]);
  assert.deepEqual(pageErrors,[]);
  await writeFile(path.join(root,'result.json'),JSON.stringify({
    sourceSha256:sha(inputText),paperSha256:sha(actual),bytes:actual.length,steps,checks,
    retryMessages:output().length,courseFiles:files.length,range:range.status,
  },null,2)+'\n');
  console.log(path.join(root,'result.json'));
});
