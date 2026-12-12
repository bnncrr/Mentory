import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

const root = resolve('test-results');
await mkdir(root,{recursive:true});
const output = await mkdtemp(join(root,'capability-settings-'));
process.env.PLAYWRIGHT_BROWSERS_PATH = resolve('.tools/browsers');
delete process.env.MENTORY_API_KEY;
delete process.env.MINDALONG_API_KEY;
const {chromium} = createRequire(import.meta.url)('../.tools/node_modules/playwright');
const header = 'synthetic-fixture-authorization';
const responseText = '合成扩展工具结果为 50。';
const prompt = '用扩展工具计算 7 的平方加一。';
const skillPrompt = '用技能包内的技能核对规则。';
const requestLocal = '保存一个待审批的本机 MCP。';
const noCapability = '确认这一轮没有刚刚停用的扩展。';
const mcpName = 'mcp__arithmetic__square_plus_one';
const skillName = 'show-your-check';
const skillContent = '先验算中间值，再说明最后的和。';
const stdioLog = join(output,'stdio.log');
const stdioScript = join(output,'server.mjs');
await writeFile(stdioScript,`import {appendFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
appendFileSync(process.argv[2],'started\\n');
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params}=JSON.parse(line);
  if (id === undefined) continue;
  const result = method === 'initialize' ? {protocolVersion:params.protocolVersion,serverInfo:{name:'fixture',version:'1.0.0'},capabilities:{tools:{}}}
    : method === 'tools/list' ? {tools:[]} : undefined;
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,...(result ? {result} : {error:{code:-32601,message:'unknown method'}})})+'\\n');
}
`);
let mcpCalls = 0, mcpHeaders = 0, seenSkill = false, seenDetach = false;
const errors = [];
const fixture = createServer(async (req,res) => {
  try {
    if (req.url?.startsWith('/mcp')) {
      if (req.method !== 'POST') { res.writeHead(405,{allow:'POST'}); return res.end(); }
      assert.equal(req.headers.authorization,header);
      mcpHeaders++;
      const {id,method,params} = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
      if (method === 'notifications/initialized') { res.writeHead(202); return res.end(); }
      const result = method === 'initialize' ? {protocolVersion:params.protocolVersion,serverInfo:{name:'arithmetic',version:'1.0.0'},capabilities:{tools:{}}}
        : method === 'tools/list' ? {tools:[{name:'square_plus_one',description:'Square an integer and add one.',inputSchema:{type:'object',properties:{value:{type:'integer'}},required:['value']}}]}
          : method === 'tools/call' ? {content:[{type:'text',text:'fixture arithmetic result 50'}]} : undefined;
      if (method === 'tools/call') {
        assert.equal(params.name,'square_plus_one');
        assert.equal(params.arguments.value,7);
        mcpCalls++;
      }
      res.writeHead(200,{'content-type':'application/json'});
      return res.end(JSON.stringify({jsonrpc:'2.0',id,...(result ? {result} : {error:{code:-32601,message:'unknown method'}})}));
    }
    if (!req.url?.endsWith('/messages')) {
      res.writeHead(200,{'content-type':'application/json'});
      return res.end('{"data":[{"id":"deepseek-flash"}]}');
    }
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    assert.ok(!JSON.stringify(body).includes(header));
    const tools = body.tools?.map(tool => tool.name) ?? [];
    const blocks = body.messages?.flatMap(message => message.content ?? []) ?? [];
    const message = blocks.findLast(block => block.type === 'text' && [prompt,skillPrompt,requestLocal,noCapability].includes(block.text))?.text;
    const receipt = blocks.findLast(block => block.type === 'tool_result');
    const catalog = blocks.findLast(block => block.type === 'text' && block.text.includes('<available_skills>'))?.text ?? '';
    if (message === prompt) {
      assert.ok(tools.includes(mcpName),'mounted MCP missing from regular conversation');
      if (!receipt || !JSON.stringify(receipt).includes('fixture arithmetic result 50')) return respond(res,{tool:mcpName,input:{value:7}});
      return respond(res,{text:responseText});
    }
    if (message === skillPrompt) {
      assert.ok(catalog.includes(skillName),'mounted skill missing from the current skills catalog');
      if (!receipt || !JSON.stringify(receipt).includes(skillContent)) return respond(res,{tool:'skill',input:{name:skillName}});
      seenSkill = true;
      return respond(res,{text:skillContent});
    }
    if (message === requestLocal) {
      if (!receipt || !JSON.stringify(receipt).includes('local-command')) return respond(res,{tool:'save_capability',input:{
        kind:'mcp',name:'local-command',transport:'stdio',command:process.execPath,args:[stdioScript,stdioLog],
      }});
      return respond(res,{text:'已保存待授权的命令。'});
    }
    if (message === noCapability) {
      assert.ok(!tools.includes(mcpName));
      assert.ok(!catalog.includes(skillName));
      seenDetach = true;
      return respond(res,{text:'已核对扩展停用。'});
    }
    return respond(res,{text:'测试学习空间。'});
  } catch (error) {
    errors.push(error.message);
    res.writeHead(500); res.end();
  }
});
await new Promise(done => fixture.listen(0,'127.0.0.1',done));
const baseUrl = 'http://127.0.0.1:' + fixture.address().port;
const config = {port:0,keyFile:'',dataDir:join(output,'workspace'),baseUrl,model:'deepseek-flash',lessonReview:false};
const browser = await chromium.launch();
let app, url;
try {
  app = await createApp(config);
  url = await app.listen();
  const grant = await post({mode:'danger-full-access',previousMode:'danger-full-access'},'/api/settings/agent-access');
  assert.equal(grant.status,200);
  const {course,teacher} = await app.store.createCourse({name:'合成课程'});
  const second = await app.store.addCourseTeacher(course.id,{name:'另一位老师'});
  const group = await app.store.createGroup(course.id,{name:'测试群',teacherIds:[teacher.id,second.id]});
  const page = await browser.newPage({viewport:{width:390,height:820}});
  page.on('pageerror',error => errors.push(error.message));
  await page.goto(url);
  async function settings() {
    if (await page.locator('#menu-toggle').isVisible()) await page.locator('#menu-toggle').click();
    await page.locator('#settings-button').click();
    await page.getByRole('button',{name:'扩展能力',exact:true}).click();
    await page.getByRole('button',{name:'添加能力',exact:true}).waitFor();
  }
  async function read() { return fetch(url+'/api/settings/capabilities').then(response => response.json()); }
  function post(input,endpoint='/api/settings/capabilities') {
    return fetch(url+endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)});
  }
  async function add(name,kind,configure) {
    await page.getByRole('button',{name:'添加能力',exact:true}).click();
    const form = page.locator('#capability-form');
    await form.getByLabel('名称',{exact:true}).fill(name);
    await form.locator('[name="kind"]').selectOption(kind);
    await configure(form);
    await form.getByRole('button',{name:'保存能力'}).click();
    await page.getByText('能力已保存。',{exact:true}).waitFor();
  }
  const closeSettings = () => page.keyboard.press('Escape');
  async function ask(text,answer) {
    await page.locator('#message-input').fill(text);
    await page.locator('#send-button').click();
    await page.getByText(answer,{exact:true}).waitFor();
  }

  await settings();
  const names = page.getByLabel('查看老师私聊');
  assert.equal(await names.locator(`option[value="${group.id}"]`).count(),0);
  await add('arithmetic','mcp',async form => {
    await form.getByLabel('服务地址').fill(baseUrl+'/mcp?token=fixture-url-value');
    await form.getByLabel('请求头（JSON）').fill(JSON.stringify({Authorization:header}));
  });
  const unmounted = await read();
  assert.ok(!JSON.stringify(unmounted).includes(header));
  assert.ok(!JSON.stringify(unmounted).includes('fixture-url-value'));
  assert.equal(mcpHeaders,0);
  const arithmetic = unmounted.items.find(item => item.name === 'arithmetic');
  const rejectedGroup = await post({action:'attach',name:arithmetic.name,revision:arithmetic.revision,teacherId:group.id,attached:true});
  assert.equal(rejectedGroup.status,400);
  const stale = await post({action:'delete',name:arithmetic.name,revision:'old-settings'});
  assert.equal(stale.status,409);
  const crossOrigin = await fetch(url+'/api/settings/capabilities',{method:'POST',headers:{origin:'https://example.org','content-type':'application/json'},body:'{}'});
  assert.equal(crossOrigin.status,403);
  await page.getByRole('button',{name:'编辑 arithmetic'}).click();
  const edit = page.locator('#capability-form');
  await edit.getByLabel('用途').fill('核对计算结果。');
  await edit.getByRole('button',{name:'保存能力'}).click();
  await page.getByText('能力已保存。',{exact:true}).waitFor();
  await page.getByRole('button',{name:'启用 arithmetic'}).click();
  await page.getByText('已在私聊启用。',{exact:true}).waitFor();
  await closeSettings();
  await ask(prompt,responseText);
  assert.equal(mcpCalls,1);
  await page.getByText('工具记录',{exact:true}).click();
  await page.getByText('调用 MCP 工具',{exact:true}).last().waitFor();
  await ask(requestLocal,'已保存待授权的命令。');

  await settings();
  await add(skillName,'skill',async form => {
    await form.getByLabel('用途').fill('完成计算后核对中间值。');
    await form.getByLabel('技能指引').fill(skillContent);
  });
  await add('study-pack','pack',form => form.getByLabel(skillName,{exact:true}).check());
  await page.getByRole('button',{name:'启用 study-pack'}).click();
  await page.getByText('已在私聊启用。',{exact:true}).waitFor();
  assert.ok(app.store.getTeacher('advisor').runtimeBotId);
  await page.getByRole('button',{name:'启用 local-command'}).click();
  await page.getByText('已在私聊启用。',{exact:true}).waitFor();
  assert.equal(await readFile(stdioLog,'utf8').catch(error => error.code),'ENOENT');
  await page.getByRole('button',{name:'授权本机命令 local-command'}).click();
  await page.getByText('本机命令已获授权。',{exact:true}).waitFor();
  await closeSettings();
  await ask(skillPrompt,skillContent);
  assert.ok(seenSkill);
  assert.match(await readFile(stdioLog,'utf8'),/started/);

  await settings();
  await page.getByRole('button',{name:'停用 arithmetic'}).click();
  await page.getByText('已在私聊停用。',{exact:true}).waitFor();
  await page.getByRole('button',{name:'删除 study-pack',exact:true}).click();
  await page.getByRole('button',{name:'确认删除 study-pack',exact:true}).click();
  await page.getByText('能力已删除。',{exact:true}).waitFor();
  assert.ok((await read()).items.some(item => item.name === skillName));
  await closeSettings();
  await ask(noCapability,'已核对扩展停用。');
  assert.ok(seenDetach);
  await settings();
  await page.screenshot({path:join(output,'settings.png')});
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await app.close();
  app = await createApp(config);
  url = await app.listen();
  let restored;
  for (let attempt=0; attempt<50; attempt++) {
    restored = await read();
    if (restored.teachers.find(entry => entry.id === 'advisor')?.states['local-command'] === 'ready') break;
    await delay(25);
  }
  assert.ok(restored.items.find(item => item.name === 'local-command').approved);
  assert.deepEqual(restored.teachers.find(entry => entry.id === 'advisor').attached,['local-command']);
  assert.equal(restored.teachers.find(entry => entry.id === 'advisor').states['local-command'],'ready');
  const permission = await post({mode:'workspace-write',previousMode:'danger-full-access'},'/api/settings/agent-access');
  assert.equal(permission.status,200);
  const restricted = await read();
  assert.equal(restricted.active,false);
  const blocked = await post({action:'attach',name:arithmetic.name,revision:restricted.items.find(item => item.name === arithmetic.name).revision,teacherId:'advisor',attached:true});
  assert.equal(blocked.status,409);
  assert.deepEqual(errors,[]);
  console.log('✓ 扩展能力设置：窄屏入口、HTTP 调用与回执、技能包、版本持久化、stdio 授权和凭据遮罩。',output);
} catch (error) {
  if (errors.length) console.error(errors);
  throw error;
} finally {
  await browser.close();
  await app?.close();
  await new Promise(done => fixture.close(done));
}
