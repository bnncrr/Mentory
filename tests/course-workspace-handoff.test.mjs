import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test from 'node:test';
import {zipSync, strToU8} from 'fflate';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const shell = value => "'" + value.replaceAll("'", "'\\''") + "'";

test('班主任原消息交接一件附件，课内原生文件进入本课资料', {timeout:120000}, async t => {
  const root = await mkdtemp(join(tmpdir(),'mentory-workspace-handoff-'));
  const name = '田野记录.zip';
  const text = '潮池观察来自石岸。';
  const zip = zipSync({'north/观察.txt':strToU8(text),'south/观察.txt':strToU8(text)});
  const archive = join(root,name);
  const keyFile = join(root,'key');
  await writeFile(archive,zip);
  await writeFile(keyFile,'isolated-wire-fixture',{mode:0o600});

  const requests = [], errors = [];
  const receipts = body => body.messages.flatMap(message =>
    Array.isArray(message.content) ? message.content.filter(block => block.type === 'tool_result') : []);
  const lastReceipt = body => receipts(body).at(-1);
  let replies = [];
  const wire = createServer(async (req,res) => {
    if(!req.url.endsWith('/messages')) return res.end('{}');
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      requests.push(body);
      const next = replies.shift();
      respond(res,typeof next === 'function' ? next(body) : next ?? {text:'已读到学生的引用。'});
    } catch (error) {
      errors.push(error);
      respond(res,{text:'夹具未能读取请求。'});
    }
  });
  await new Promise(done => wire.listen(0,'127.0.0.1',done));
  let app, browser;
  t.after(async () => {
    await browser?.close();
    await app?.close();
    wire.closeAllConnections();
    await new Promise(done => wire.close(done));
    await rm(root,{recursive:true,force:true});
  });
  app = await createApp({dataDir:join(root,'workspace'),port:0,previousPort:0,keyFile,
    baseUrl:'http://127.0.0.1:'+wire.address().port,mock:false});
  const base = await app.listen();
  async function setPolicy(previousMode,mode) {
    const response = await fetch(base+'/api/settings/agent-access',{
      method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({mode,previousMode}),
    });
    assert.equal((await response.json()).mode,mode);
  }
  await setPolicy('danger-full-access','course-only');
  const {chromium} = createRequire(import.meta.url)('../.tools/node_modules/playwright');
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= resolve('.tools/browsers');
  browser = await chromium.launch();
  const page = await browser.newPage({acceptDownloads:true,viewport:{width:1440,height:900}});
  async function send(value) {
    await page.locator('#message-input').fill(value);
    const response = page.waitForResponse(r => r.url() === base+'/api/messages' && r.request().method() === 'POST');
    await page.getByRole('button',{name:'发送消息'}).click();
    const {message,runId,error} = await (await response).json();
    assert.ok(runId,error);
    let run;
    for (let i = 0; i < 600; i++) {
      run = app.store.getRun(runId);
      if (['complete','error','cancelled','interrupted'].includes(run.status)) break;
      await new Promise(done => setTimeout(done,50));
    }
    assert.deepEqual(errors,[]);
    assert.equal(run.status,'complete',run.error);
    return message;
  }
  await page.goto(base+'/#chat/advisor');
  const call = (tool,input) => ({tool,input});
  const courseName = '应用统计';
  replies = [call('create_course',{name:'统计'}),call('create_course',{name:courseName}),call('create_course',{name:'版面设计'}),{text:'已建好这些课。'}];
  await send('请建统计、应用统计和版面设计三门课。');
  const [course,other,shortCourse] = [courseName,'版面设计','统计'].map(name => app.store.getState().courses.find(c => c.name === name));
  assert.ok(course && other && shortCourse);

  await page.locator('#file-input').setInputFiles(archive);
  await page.locator('#attachment-tray').getByText(name,{exact:true}).waitFor();
  assert.equal(app.store.getCourse(course.id).materials.length,0);
  const [source] = app.store.getAdvisorFiles();
  assert.equal(source.sha256,hash(zip));
  const advice='应用统计的资料怎么整理比较好？';
  const adviceStart=requests.length;
  replies = [{text:'可以先分讲义、练习和参考三类，再按主题分文件夹。'}];
  const inquiry=await send(advice);
  assert.equal(app.store.getMessage('advisor',inquiry.id).attachments[0].id,source.id);
  assert.equal(app.store.getCourse(course.id).materials.length,0);
  assert.ok(requests.slice(adviceStart).some(body=>JSON.stringify(body.messages).includes(advice)));
  assert.ok(!requests.slice(adviceStart).flatMap(receipts).some(result=>JSON.stringify(result).includes(inquiry.id)));
  await page.getByText('可以先分讲义、练习和参考三类，再按主题分文件夹。',{exact:true}).waitFor();
  console.log('受控建议轮保留原附件，应用统计资料仍为空');

  await page.locator('#file-input').setInputFiles(archive);
  await page.locator('#attachment-tray').getByText(name,{exact:true}).waitFor();
  await page.getByRole('button',{name:'添加附件或引用'}).click();
  const popup=page.locator('#composer-picker');
  await popup.getByRole('option',{name:/引用课程空间/}).click();
  await popup.getByRole('searchbox').fill(courseName);
  await popup.getByRole('searchbox').press('Enter');
  await page.getByRole('button',{name:/移除课程 · 应用统计/}).waitFor();
  let switched;
  const prompt = '把这个包放进应用统计这门课。';
  replies = [
    call('course_directory',{query:courseName}),
    body => {
      assert.match(JSON.stringify(body.messages),new RegExp(source.id));
      switched = body.tools.some(tool => tool.name === 'course_workspace');
      return switched ? call('course_workspace',{courseId:other.id,materialId:source.id})
        : call('bash',{workdir:course.workDir,description:'把观察记录放进课程目录',command:'python3 -m zipfile -e '+shell(source.path)+' materials'});
    },
    body => {
      if(!switched)return {text:'我已检查这次整理的结果。'};
      assert.equal(lastReceipt(body).is_error,true);
      assert.match(JSON.stringify(lastReceipt(body)),/明确指定的在学课程/);
      return call('course_workspace',{courseId:course.id,materialId:source.id});
    },
    body => {
      assert.equal(lastReceipt(body).is_error,false,JSON.stringify(lastReceipt(body)));
      const {attachment,workDir} = JSON.parse(lastReceipt(body).content[0].text);
      assert.equal(workDir,join(course.workDir,'materials'));
      assert.equal(attachment.sha256,source.sha256);
      const input = shell(attachment.path);
      const command = [
        'test "$(pwd)" = '+shell(workDir),
        'test ! -e ../AGENTS.md',
        'test ! -w ..',
        'test -r '+input,
        'test ! -w '+input,
        'test ! -e '+shell(other.workDir),
        'python3 -m zipfile -e '+input+' .',
      ].join(' && ');
      return call('bash',{description:'把观察记录放进课程目录',command,workdir:workDir});
    },
    body => {
      assert.equal(lastReceipt(body).is_error,false,JSON.stringify(lastReceipt(body)));
      return call('bash',{description:'读取班主任工作目录的文件',
        command:'test -r '+shell(source.path)+' && test ! -e '+shell(join(course.workDir,'materials','north','观察.txt'))+' && pwd'});
    },
    {text:'我已检查这次整理的结果。'},
  ];
  const original = await send(prompt);

  const results = receipts(requests.at(-1));
  assert.equal(app.store.getMessage('advisor',original.id).courseReference.id,course.id);
  console.log('课程工具请求回执',JSON.stringify(results.slice(-4)));
  if(switched){
    assert.equal(results.at(-1).is_error,false,JSON.stringify(results.at(-1)));
    assert.ok(results.at(-1).content.some(item=>item.text.trim()===app.store.getTeacher('advisor').workDir),
      '同轮的普通命令仍在班主任目录');
    assert.match(JSON.stringify(results.at(-2)),/本课资料已更新/);
    const handoff=JSON.parse(results.at(-3).content[0].text);
    assert.deepEqual([handoff.courseId,handoff.messageId,handoff.attachment.id,handoff.attachment.sha256],
      [course.id,original.id,source.id,hash(zip)]);
  }
  assert.equal((await (await fetch(base+'/api/courses/'+other.id+'/library-directory')).json()).total,0);
  const directory = await (await fetch(base+'/api/courses/'+course.id+'/library-directory?query='+encodeURIComponent('观察'))).json();
  assert.equal(directory.files?.length,2,'本课资料应收录普通文件工具写入的两个相对路径');
  const rows = directory.files.filter(row => row.name === '观察.txt');
  assert.equal(new Set(rows.map(row => row.id)).size,2);
  for (const row of rows) {
    assert.equal(await (await fetch(base+row.url)).text(),text);
  }
  await page.goto(base+'/#chat/'+course.teacherId);
  await page.locator('#open-reader').click();
  await page.getByRole('searchbox',{name:'搜索本课资料'}).fill('观察');
  const button = page.locator('[data-reader-open="'+rows[0].id+'"]').first();
  await button.click();
  await page.locator('[data-reader-sheet]').getByText(text,{exact:false}).waitFor();
  await page.locator('[data-reader-drawer]').click();
  await page.getByRole('button',{name:'引用整份文件',exact:true}).click();
  const cited = await send('我们看一下我引用的观察记录。');
  const [reference] = app.store.getMessage(course.teacherId,cited.id).references;
  assert.equal(reference.materialId,rows[0].id);
  assert.equal(reference.sha256,hash(text));
  assert.match(reference.context,/石岸/);
  console.log('本课资料路径和发送引用',JSON.stringify({paths:rows.map(row => row.path),materialId:reference.materialId}));

  await page.goto(base+'/#chat/advisor');
  const endpoint = '/api/teachers/advisor/messages/'+original.id+'/attachments/0';
  const attachment = page.locator('[data-message-id="'+original.id+'"]').getByRole('link',{name,exact:true});
  assert.equal(await attachment.getAttribute('href'),endpoint);
  await attachment.click();
  const downloadLink = page.locator('.reader-navigation').getByRole('link',{name:/打开原件|下载原件/});
  const downloadEvent = page.waitForEvent('download');
  await downloadLink.click();
  const download = await downloadEvent;
  assert.equal(download.url(),base+endpoint);
  assert.equal(hash(await readFile(await download.path())),hash(zip));
  assert.equal(app.store.getMessage('advisor',original.id).attachments[0].id,source.id);
  console.log('同一原消息浏览器下载 SHA-256',hash(zip));

  await page.goto(base+'/#chat/'+course.teacherId);
  const library = '/api/courses/'+course.id+'/library-directory';
  const trashed = await page.request.post(base+library,{data:{action:'trashFile',id:rows[1].id}});
  assert.equal(trashed.status(),200,await trashed.text());
  const south = 'materials/south/观察.txt';
  const native = command => call('bash',{description:'更新本课的普通文件',command});
  const writeAndCheck = async (message,command) => {
    replies = [native(command),{text:'我已检查结果。'}];
    await send(message);
    const result = lastReceipt(requests.at(-1));
    assert.equal(result.is_error,false,JSON.stringify(result));
    assert.match(JSON.stringify(result),/本课资料已更新/);
  };
  await writeAndCheck('先把南边记录从工作目录挪开，并补上普通文本。',[
    'mv '+shell(south)+' .south-test-backup',
    'printf %s '+shell('第三份观察')+' > materials/补充.txt',
  ].join(' && '));
  await writeAndCheck('把南边记录放回工作目录，北边资料换成新版。',[
    'mv .south-test-backup '+shell(south),
    'printf %s '+shell('北边记录新版')+' > '+shell('materials/north/观察.txt'),
  ].join(' && '));
  const state = app.store.getCourse(course.id);
  assert.equal(state.materials.some(row => row.id === rows[1].id),false);
  assert.equal(app.store.getMaterialTrash(course.id).filter(row => row.id === rows[1].id).length,1);
  assert.equal(state.materials.some(row => row.name === '补充.txt'),true);
  assert.equal(await (await fetch(base+rows[0].url)).text(),text);
  assert.deepEqual(app.store.getMessage(course.teacherId,cited.id).references[0],reference);
  console.log('普通文件新增、已引用版本及回收资料复现核对通过');

  await page.goto(base+'/#chat/advisor');
  replies = [call('course_workspace',{courseId:shortCourse.id,materialId:source.id}),
    native('test ! -r '+shell(join(course.workDir,'materials','补充.txt'))),
    {text:'知道了，先保留在原消息。'}];
  await send('先别动统计的资料。');
  const offScope = receipts(requests.at(-1)).slice(-2);
  assert.equal(offScope[0].is_error,true);
  assert.match(JSON.stringify(offScope[0]),/这条消息提供或明确引用/);
  assert.equal(offScope[1].is_error,false);
  console.log('错课、只读原件及原轮次以外访问均按原生回执核对');

  const ordinary = join(root,'版式笔记.txt');
  await writeFile(ordinary,'对齐页边距。');
  await page.locator('#file-input').setInputFiles(ordinary);
  await page.locator('#attachment-tray').getByText('版式笔记.txt',{exact:true}).waitFor();
  const attachmentRecord = app.store.getAdvisorFiles().find(file => file.name === '版式笔记.txt');
  replies = [
    call('course_workspace',{courseId:other.id,materialId:attachmentRecord.id}),
    body => {
      const result = lastReceipt(body);
      assert.equal(result.is_error,false);
      const {attachment,workDir} = JSON.parse(result.content[0].text);
      assert.equal(attachment.id,attachmentRecord.id);
      return call('bash',{description:'复制本课的普通附件',workdir:workDir,
        command:'cp -- '+shell(attachment.path)+' '+shell(attachment.name)});

    },
    {text:'我已检查版面设计的资料。'},
  ];
  await send('请把这份笔记放进版面设计。');
  assert.equal(lastReceipt(requests.at(-1)).is_error,false);
  const [plain] = app.store.getCourse(other.id).materials;
  assert.equal(plain.sha256,hash('对齐页边距。'));
  assert.equal(await (await fetch(base+plain.url)).text(),'对齐页边距。');
  console.log('第二门课经相同聊天入口复制普通附件通过');

  await setPolicy('course-only','read-only');
  const readOnlyFile = join(root,'待看笔记.txt');
  await writeFile(readOnlyFile,'校对标题。');
  await page.locator('#file-input').setInputFiles(readOnlyFile);
  await page.locator('#attachment-tray').getByText('待看笔记.txt',{exact:true}).waitFor();
  const readOnlySource = app.store.getAdvisorFiles().find(file => file.name === '待看笔记.txt');
  replies = [call('course_workspace',{courseId:other.id,materialId:readOnlySource.id}),{text:'本机文件目前是只读的。'}];
  await send('请把待看笔记放进版面设计。');
  assert.equal(lastReceipt(requests.at(-1)).is_error,true);
  assert.match(JSON.stringify(lastReceipt(requests.at(-1))),/权限为只读/);
  assert.deepEqual(app.store.getCourse(other.id).materials.map(file => file.id),[plain.id]);
  console.log('只读档位拒绝交接并保留已上传原件');

  await setPolicy('read-only','workspace-write');
  await page.locator('#file-input').setInputFiles(readOnlyFile);
  await page.locator('#attachment-tray').getByText('待看笔记.txt',{exact:true}).waitFor();
  replies=[
    call('course_workspace',{courseId:other.id,materialId:readOnlySource.id}),
    body => {
      const {workDir,attachment}=JSON.parse(lastReceipt(body).content[0].text);
      return call('bash',{description:'测试资料命令的前台期限',workdir:workDir,timeoutMs:400,
        command:'sleep 2 && cp -- '+shell(attachment.path)+' delayed.txt'});
    },
    {text:'这次整理没有完成。'},
  ];
  await send('请把待看笔记放进版面设计。');
  const timed=lastReceipt(requests.at(-1));
  console.log('资料命令超时回执',JSON.stringify(timed));
  await new Promise(done=>setTimeout(done,2100));
  await assert.rejects(stat(join(other.workDir,'materials','delayed.txt')),{code:'ENOENT'});
  assert.match(JSON.stringify(timed),/已停止/);
});
