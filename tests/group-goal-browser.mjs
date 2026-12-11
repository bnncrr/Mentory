import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import {mkdir, mkdtemp,readFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

await mkdir('test-results',{recursive:true});
const work=await mkdtemp(resolve('test-results/group-goal-'));
const title='验证逆变换';
const brief='请把原题的存在性和唯一性分开核对。';
const original='我想先核对课件里的例子。';
const regular='普通点名只请复核老师补充';
const startRequest='检查原式，验收时我能复验原题两项条件。现在可以开始了。';
const pauseRequest='先暂停群目标，等我找齐资料。';
const privateText='私聊证据不会发给群';
const otherText='另一个群的讨论不会发给当前群';
const attempts=new Map(), assigned=new Map(), receipts=[], faults=[];
let group, otherGroup, admin, reviewer;

function blocks(request, role) {
  return request.messages.filter(message=>message.role===role).flatMap(message=>
    typeof message.content==='string'?[{type:'text',text:message.content}]:message.content??[]);
}

const model=createServer(async(req,res)=>{
  try{
    if(!req.url.endsWith('/messages'))return res.end('{"data":[{"id":"deepseek-flash"}]}');
    const request=JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    const last=blocks(request,'user').filter(block=>block.type==='text').map(block=>block.text)
      .findLast(text=>[regular,brief,startRequest,pauseRequest].some(request=>text.includes(request)));
    if(!last||!request.tools?.some(tool=>tool.name==='group_goal'))return respond(res,{text:'收到。'});
    const context=JSON.stringify([request.system,request.messages]);
    assert.ok(context.includes(group.id),'the native group context knows the current product ID');
    assert.ok(!context.includes(privateText));
    assert.ok(!context.includes(otherText));
    const current=last.split('This round so far, starting with the new message (oldest first):').at(-1);
    const action=current.includes(brief)?'draft'
      :current.includes(startRequest)?'start':current.includes(pauseRequest)?'pause':'ordinary';
    const speaker=context.includes('你是'+admin.name+'。')?admin.name:reviewer.name;
    if(!assigned.has(action))assigned.set(action,new Set());
    assigned.get(action).add(speaker);
    if(action==='ordinary'||speaker!==admin.name)
      return respond(res,{text:speaker+'已看过本群的资料。'});
    const count=attempts.get(action)??0;
    attempts.set(action,count+1);
    const tool=input=>respond(res,{tool:'group_goal',input});
    if(action==='draft'&&count===0){
      assert.ok(last.includes(original)&&last.includes(brief));
      assert.match(last,/附件 "讲义\.txt" · 21 字节 · 只读使用的本机副本路径/);
      assert.doesNotMatch(last,/上传附件的原文/);
      return tool({group:otherGroup.id,action:'draft',title:'向错误群写入',brief});
    }
    const result=blocks(request,'user').filter(block=>block.type==='tool_result').at(-1);
    const text=typeof result?.content==='string'?result.content:result?.content?.map(block=>block.text||'').join('\n');
    if(action==='draft'&&count===1){
      assert.match(text,/当前对话只能处理本群/);
      receipts.push(text);
      return tool({action,title,brief});
    }
    if(action==='start'&&count===0){
      const mention=/@课程成员-[a-f0-9]{24}/.exec(context)?.[0]?.slice(1);
      assert.ok(mention);
      return tool({action,title,objective:'核对逆变换的条件',acceptance:'学生能复验原题两项条件',
        stages:[{title:'检查原式',acceptance:'两项条件有出处',tasks:[{bot:mention,task:'按原题逐条核对条件'}]}]});
    }
    if(action==='pause'&&count===0)return tool({action});
    if(count===(action==='draft'?2:1)){
      assert.ok(text);
      receipts.push(text);
      return respond(res,{text:'已按本群目标工具的回执处理。'});
    }
    return respond(res,{text:'PASS'});
  }catch(error){
    faults.push(error.stack);
    res.writeHead(500,{'content-type':'application/json'});
    res.end('{"error":{"type":"api_error","message":"Group goal fixture failed"}}');
  }
});
await new Promise(done=>model.listen(0,'127.0.0.1',done));
let app,browser;
try{
  app=await createApp({port:0,dataDir:join(work,'workspace'),lessonReview:false,
    baseUrl:'http://127.0.0.1:'+model.address().port,model:'deepseek-flash'});
  const origin=await app.listen();
  const {course,teacher}=await app.store.createCourse({name:'逆变换验收'});
  admin=teacher;
  reviewer=await app.store.addCourseTeacher(course.id,{name:'复核老师'});
  await app.store.addCourseTeacher(course.id,{name:'另一位私教'});
  const teacherIds=[admin.id,reviewer.id];
  group=await app.store.createGroup(course.id,{name:'作业复核群',teacherIds});
  otherGroup=await app.store.createGroup(course.id,{name:'其他资料讨论群',teacherIds});
  await app.store.addMessage(admin.id,{id:'private-source',role:'user',text:privateText});
  await app.store.addMessage(otherGroup.id,{id:'other-group-source',role:'user',text:otherText});
  process.env.PLAYWRIGHT_BROWSERS_PATH=resolve('.tools/browsers');
  const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
  browser=await chromium.launch();
  const page=await browser.newPage({viewport:{width:1320,height:860}});
  page.setDefaultTimeout(12000);
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  const input=page.locator('#message-input'), picker=page.locator('#composer-picker');
  const dialog=page.getByRole('dialog',{name:'群目标'});
  const plus=page.getByRole('button',{name:'添加附件或引用'});
  const goto=target=>page.goto(origin+'/#chat/'+encodeURIComponent(target));
  await goto('advisor');
  await page.locator('#message-input:enabled').waitFor();
  await input.fill('/群目标');
  await picker.getByText('「/群目标」只用于课程群聊。').waitFor();
  await input.press('Enter');
  await input.press('Enter');
  assert.equal(app.store.getMessages('advisor').filter(message=>message.role==='user').length,0);
  assert.equal(await input.inputValue(),'/群目标');
  await input.press('Escape');
  await plus.click();
  assert.equal(await picker.getByRole('option',{name:/群目标/}).count(),0);
  await goto(admin.id);
  await page.locator('#message-input:enabled').waitFor();
  await plus.click();
  assert.equal(await picker.getByRole('option',{name:/群目标/}).count(),0);
  await goto(otherGroup.id);
  await page.locator('#message-input:enabled').waitFor();
  await plus.click();
  await picker.getByRole('option',{name:/群目标/}).click();
  await dialog.getByRole('button',{name:'在群里讨论'}).waitFor();
  await dialog.getByText('这个群还没有目标。').waitFor();
  await dialog.getByRole('button',{name:'关闭',exact:true}).click();
  await goto(group.id);
  await page.locator('#message-input:enabled').waitFor();
  for(const literal of ['原文\n```\n/群目标','原文\n`/群目标`','看这个路径\n/群目标/assets']){
    await input.fill(literal);
    assert.equal(await picker.isVisible(),false,literal);
  }
  await input.fill(regular+' @复核老师');
  await input.press('Enter');
  await page.getByRole('button',{name:'发送消息'}).click();
  await page.getByText('复核老师已看过本群的资料。',{exact:true}).waitFor();
  await page.locator('#message-input:enabled').waitFor();
  assert.deepEqual([...assigned.get('ordinary')],[reviewer.name]);
  await page.locator('#file-input').setInputFiles({name:'讲义.txt',mimeType:'text/plain',buffer:Buffer.from('上传附件的原文')});
  await page.getByRole('button',{name:'移除附件 讲义.txt'}).waitFor();
  await input.fill(original+' @复核老师');
  await input.press('Enter');
  assert.equal(await page.locator('.context-chip').count(),1);
  const openGoal=async prefix=>{
    await input.fill(prefix?prefix+'\n/群目标':'/群目标');
    await picker.getByRole('option',{name:/群目标/}).waitFor();
    await input.press('Enter');
    await dialog.getByRole('button',{name:'在群里讨论'}).waitFor();
  };
  const messages=()=>app.store.getMessages(group.id);
  const before=messages().length;
  await openGoal(original);
  await dialog.getByText('这个群还没有目标。').waitFor();
  await dialog.getByRole('button',{name:'关闭',exact:true}).click();
  assert.equal(await input.inputValue(),original+'\n');
  assert.equal(await page.locator('.context-chip').count(),1);
  await openGoal(original);
  await dialog.getByRole('button',{name:'在群里讨论'}).click();
  await dialog.waitFor({state:'hidden'});
  assert.equal(messages().length,before);
  assert.equal(await input.inputValue(),original+'\n');
  assert.equal(await input.evaluate(node=>document.activeElement===node),true);
  assert.equal(await page.locator('.context-chip').count(),1);
  await page.getByRole('button',{name:'移除附件 讲义.txt'}).waitFor();
  await input.fill(original+'\n'+brief+' @'+admin.name);
  await input.press('Enter');
  await page.reload();
  await page.locator('#message-input:enabled').waitFor();
  assert.equal((await input.inputValue()).trim(),original+'\n'+brief);
  assert.equal(await page.locator('.context-chip').count(),2);
  await page.getByRole('button',{name:'移除附件 讲义.txt'}).waitFor();
  const receipt=(text)=>page.locator('.message.system').getByText(text,{exact:true});
  const send=async text=>{
    await page.getByRole('button',{name:'发送消息'}).click();
    await receipt(text).waitFor();
    await page.locator('#message-input:enabled').waitFor();
  };
  await send('群目标商定中 · '+title);
  assert.deepEqual(faults,[]);
  assert.deepEqual([...assigned.get('draft')].sort(),[admin.name,reviewer.name].sort());
  const sent=messages().find(message=>message.role==='user'&&message.text.includes(brief));
  assert.deepEqual(sent.contextReferences.map(ref=>ref.id),[reviewer.id,admin.id]);
  assert.equal(sent.attachments[0].name,'讲义.txt');
  const uploaded=app.store.getCourse(group.courseId).materials.find(file=>file.id===sent.attachments[0].id);
  assert.equal(await readFile(uploaded.path,'utf8'),'上传附件的原文');
  const goalState=async id=>{
    const result=await page.request.get(origin+'/api/teachers/'+encodeURIComponent(id));
    assert.equal(result.status(),200);
    return (await result.json()).groupWork;
  };
  assert.equal((await goalState(group.id)).goal.status,'drafting');
  assert.equal((await goalState(group.id)).goalAdminTeacherId,admin.id);
  assert.equal((await goalState(otherGroup.id))?.goal,undefined);
  await openGoal('');
  await dialog.getByText('商定中',{exact:true}).waitFor();
  const discuss=async text=>{
    await dialog.getByRole('button',{name:'在群里讨论'}).click();
    await input.fill(text+' @'+admin.name);
    await input.press('Enter');
  };
  await discuss(startRequest);
  await send('已开始群目标 · '+title);
  assert.equal((await goalState(group.id)).goal.status,'active');
  await openGoal('');
  await dialog.getByText('学生能复验原题两项条件',{exact:true}).waitFor();
  await discuss(pauseRequest);
  await send('已暂停群目标 · '+title);
  assert.equal((await goalState(group.id)).goal.status,'paused');
  assert.equal((await goalState(otherGroup.id))?.goal,undefined);
  assert.deepEqual(faults,[]);
  assert.equal(receipts.length,4);
  const notices=messages().filter(message=>message.source?.kind==='group-goal-receipt');
  assert.deepEqual(notices.map(message=>[message.role,message.authorTeacherId,message.source.event]),
    [['system',undefined,'draft'],['system',undefined,'start'],['system',undefined,'pause']]);
  await page.reload();
  await receipt('已暂停群目标 · '+title).waitFor();
  assert.equal(await receipt('已暂停群目标 · '+title).count(),1);
  await page.locator('#message-input:enabled').waitFor();
  await page.route('**/api/teachers/'+encodeURIComponent(group.id)+'?summary=1&history=links',async route=>{
    const response=await route.fetch();
    const {groupWork,...detail}=await response.json();
    assert.ok(groupWork);
    await route.fulfill({response,json:detail});
  },{times:1});
  await input.fill('/群目标');
  await input.press('Enter');
  await dialog.getByText('群目标暂时无法读取。请关闭后重试。',{exact:true}).waitFor();
  assert.equal(await dialog.locator('#group-goal-form').count(),0);
  await dialog.getByRole('button',{name:'关闭窗口'}).click();
  await openGoal('');
  await dialog.getByText('当前阶段',{exact:true}).waitFor();
  await page.screenshot({path:join(work,'goal-desktop.png'),animations:'disabled'});

  const phone=await browser.newPage({viewport:{width:360,height:700},isMobile:true,hasTouch:true});
  phone.on('pageerror',error=>errors.push(error.message));
  await phone.goto(origin+'/#chat/'+encodeURIComponent(group.id));
  await phone.getByRole('button',{name:'添加附件或引用'}).tap();
  await phone.getByRole('option',{name:/群目标/}).tap();
  const touchDialog=phone.getByRole('dialog',{name:'群目标'});
  await touchDialog.getByText('已暂停',{exact:true}).waitFor();
  assert.equal(await touchDialog.locator('form').count(),0);
  assert.ok(await touchDialog.evaluate(dialog=>{
    const rect=dialog.getBoundingClientRect();
    return rect.left>=0&&rect.right<=innerWidth&&dialog.scrollWidth<=dialog.clientWidth+1;
  }));
  await phone.screenshot({path:join(work,'goal-touch.png'),animations:'disabled'});
  await touchDialog.getByRole('button',{name:'在群里讨论'}).tap();
  assert.equal(await phone.locator('#message-input').inputValue(),'');
  assert.equal((await goalState(group.id)).goal.status,'paused');
  assert.deepEqual(errors,[]);
  console.log('课程群 /群目标、触屏＋、原生草案/开始/暂停及回执、保留草稿与当前群授权通过。',work);
}catch(error){
  if(faults.length)console.error(faults);
  throw error;
}finally{
  await browser?.close();
  await app?.close();
  model.closeAllConnections();
  await new Promise(done=>model.close(done));
}
