import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import http from 'node:http';
import {createRequire} from 'node:module';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

const root = path.resolve('test-results');
await mkdir(root, {recursive:true});
const directory = await mkdtemp(path.join(root, 'native-question-'));
const keyFile = path.join(directory, 'provider-key');
const dataDir = path.join(directory, 'data');
await writeFile(keyFile, 'native-question-fixture', {mode:0o600});
process.env.PLAYWRIGHT_BROWSERS_PATH = path.resolve('.tools/browsers');
const {chromium} = createRequire(import.meta.url)('../.tools/node_modules/playwright');
const replies = [], requests = [], errors = [];
const report = {checks:[]};
const provider = http.createServer(async (req, res) => {
  if (!req.url.endsWith('/messages')) {
    res.writeHead(200, {'content-type':'application/json'});
    return res.end(JSON.stringify({data:[{id:'deepseek-flash'}]}));
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const wire = JSON.parse(Buffer.concat(chunks));
  if (!wire.tools?.length) return respond(res, {text:'继续。'});
  requests.push(wire);
  respond(res, replies.shift() ?? {text:'本机测试收到了额外的请求。'});
});

let app, browser, page, base;
async function start(port) {
  app = await createApp({
    port, dataDir, keyFile, lessonReview:false, model:'deepseek-flash',
    baseUrl:'http://127.0.0.1:' + provider.address().port,
  });
  return app.listen();
}
async function runAfterClick(click, route, reply, status='complete') {
  replies.push(...[].concat(reply));
  const received = page.waitForResponse(response => response.url() === base + route && response.request().method() === 'POST');
  await click();
  const response = await received, sent = await response.json();
  assert.ok(response.ok(), sent.error);
  let run;
  for (let i = 0; i < 500; i++) {
    run = app.store.getRun(sent.runId);
    if (run && !['capturing','pending','queued','running'].includes(run.status)) break;
    await delay(40);
  }
  assert.equal(run?.status, status, run?.error);
  assert.equal(replies.length, 0);
  await page.locator('#message-input:enabled').waitFor();
  return run;
}
const nativeState = async () => JSON.parse(await readFile(path.join(dataDir,'harness','bot','state.json'), 'utf8'));
const answerBlock = (request, cardId) => request.messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
  .filter(block => block.type === 'text' && block.text.startsWith('{"kind":"answer_to_pending_'))
  .map(block => JSON.parse(block.text)).find(answer => answer.answers?.[0]?.id === cardId);

try {
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  base = await start(0);
  const {teacher} = await app.store.createCourse({name:'概率论'});
  const other = await app.store.createCourse({name:'另一门课'});
  browser = await chromium.launch();
  page = await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  page.on('pageerror',error => errors.push(error.message));
  const legacy=await app.store.addMessage(teacher.id,{role:'assistant',text:'过去的课堂内容',processingMs:1300,
    calculations:[{mode:'batch',results:[{name:'trial_result',result:4}]}],toolReceipts:[{name:'check_math',status:'completed'}]});
  await page.goto(base + '/#chat/' + encodeURIComponent(teacher.id));
  assert.match(await page.locator('[data-message-id="'+legacy.id+'"]').innerText(),/过去的课堂内容/);
  assert.doesNotMatch(await page.locator('[data-message-id="'+legacy.id+'"]').innerText(),/检查算式|trial_result|check_math/);

  const composer = page.getByLabel('给老师发消息');
  const send = page.getByRole('button', {name:'发送消息'});
  const ask = '先核对**题设**里的 $x=0$，还是其他步骤？';
  const firstOption = '题设';
  const secondOption = String.raw`**换元** \(y_0=1\)`;
  await composer.fill('课上时间有限，请先问我想核对哪一步。');
  const askTurn = await runAfterClick(()=>send.tap(), '/api/messages', [{
    tool:'ask_user', intro:'我们先确定检查顺序。',
    input:{question:ask,detail:[
      '从**条件**开始。',
      '- 预算 $5 and $10',
      '- 源码 `$do_not_parse$`',
      '- 原文 <img src="invalid" alt="literal">',
      String.raw`- 核对 \(a_b\)`,
    ].join('\n'),options:[{label:firstOption},{label:secondOption,description:'核对 $y_0$ 的[范围](/#files)'}],multiSelect:true,allowCustom:true},
  }]);
  const original = app.store.getMessage(teacher.id, askTurn.assistantMessageId);
  const question = original.question;
  assert.equal(question.question, ask);
  assert.equal(original.text, '我们先确定检查顺序。');
  assert.equal(original.calculations,undefined);
  const accessibleQuestion = /先核对题设里的 x = 0\s*，还是其他步骤？/;
  const form = page.getByRole('form', {name:accessibleQuestion});
  const choice = form.getByRole('checkbox',{name:'换元 y 0 = 1 核对 y 0 的范围'});
  await form.waitFor();
  const newReply=page.locator('[data-message-id="'+original.id+'"]');
  assert.doesNotMatch(await newReply.innerText(),/查看核算结果|trial_result|check_math/);
  const detail = form.locator('.native-question-detail');
  assert.deepEqual(await form.locator('.katex annotation').allTextContents(), ['x=0','a_b','y_0=1','y_0']);
  assert.equal(await form.locator('legend strong').textContent(),'题设');
  assert.equal(await detail.locator('li').count(),4);
  assert.match(await detail.innerText(),/\$5 and \$10/);
  assert.equal(await detail.locator('code').textContent(),'$do_not_parse$');
  assert.match(await detail.innerText(),/<img src="invalid" alt="literal">/);
  assert.equal(await detail.locator('img').count(),0);
  assert.equal(await form.locator('legend, label.native-question-option').locator('a, button, [tabindex]').count(),0);
  assert.match(await form.ariaSnapshot(), /math: x = 0/);
  assert.equal(await choice.getAttribute('value'),secondOption);
  assert.ok(requests[0].tools.some(tool=>tool.name==='ask_user'));
  const sessionId = app.store.getTeacher(teacher.id).upstreamSessionId;
  assert.equal((await nativeState()).questions[sessionId].id, question.id);
  report.checks.push('原生 ask_user 停在提问卡，伴知保存相同的问题编号和模型引言');

  const attempt = (teacherId, input) => page.request.post(base + '/api/messages', {data:{teacherId,questionAnswer:{id:question.id,...input}}});
  assert.equal((await attempt(other.teacher.id,{selected:['题设']})).status(), 409);
  assert.equal((await attempt(teacher.id,{selected:['另一个问题的选项']})).status(), 422);
  assert.equal((await nativeState()).questions[sessionId].id, question.id);
  await composer.fill('这是稍后才发的独立草稿。');

  const port = app.config.port;
  await app.close();
  app = undefined;
  assert.equal(await start(port), base);
  await page.reload();
  await form.waitFor();
  assert.doesNotMatch(await newReply.innerText(),/查看核算结果|trial_result|check_math/);
  assert.deepEqual(await form.locator('.katex annotation').allTextContents(), ['x=0','a_b','y_0=1','y_0']);
  assert.equal(await composer.inputValue(), '这是稍后才发的独立草稿。');
  await form.getByRole('checkbox',{name:firstOption,exact:true}).check();
  await choice.check();
  await form.getByRole('textbox',{name:'自己的回答'}).fill('请保留我的原式。');
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.screenshot({path:path.join(directory,'question.png')});
  const answer = await runAfterClick(()=>form.getByRole('button',{name:'发送回答'}).tap(), '/api/messages',
    {text:'读取原式。',error:'本机模型模拟连接中断。'}, 'error');
  const entered = app.store.getMessage(teacher.id,answer.userMessageId);
  assert.equal(entered.questionId,question.id);
  assert.equal(entered.text,`${firstOption}、${secondOption}、请保留我的原式。`);
  assert.ok(entered.submission.imageUrl);
  const received = answerBlock(requests.at(-1),question.id);
  assert.equal(received.tool,'ask_user');
  assert.deepEqual(received.answers,[{id:question.id,selected:[firstOption,secondOption],custom:'请保留我的原式。'}]);
  assert.equal((await nativeState()).questions[sessionId],undefined);
  assert.equal(await composer.inputValue(), '这是稍后才发的独立草稿。');
  const duplicate = await attempt(teacher.id,{selected:['题设']});
  assert.equal((await duplicate.json()).runId,answer.id);
  report.checks.push('手机重启后提交多选及自填回答，原生模型请求收到结构化答案，板书和独立草稿保留');

  const retry = page.getByRole('button',{name:'继续这次辅导'});
  const resumption = await runAfterClick(()=>retry.tap(), '/api/runs/' + answer.id + '/retry',
    {text:'我会核对题设和换元范围，并保留你写的原式。'});
  assert.equal(resumption.userMessageId,answer.userMessageId);
  assert.deepEqual(answerBlock(requests.at(-1),question.id).answers,received.answers);
  assert.equal(app.store.getMessages(teacher.id).filter(message=>message.questionId===question.id).length,1);
  report.checks.push('中断重试与重复提交沿用同一条原答及原生问题身份');
  await page.reload();
  const settled = page.getByRole('region',{name:accessibleQuestion});
  await settled.getByText('提问已结束').waitFor();
  assert.deepEqual(await settled.locator('.katex annotation').allTextContents(), ['x=0','a_b','y_0=1','y_0']);
  assert.equal(await settled.locator('input').count(),0);
  const renderedAnswer = page.locator(`[data-message-id="${entered.id}"] .message-content`);
  assert.equal(await renderedAnswer.locator('strong').textContent(),'换元');
  assert.equal(await renderedAnswer.locator('.katex annotation').textContent(),'y_0=1');
  report.checks.push('提问、说明、选项及历史卡沿用安全 Markdown 与 KaTeX；已发回答保留原选项值并正确排版');

  await composer.fill('请问我想先用哪个例子。');
  const cardOnly = await runAfterClick(()=>send.tap(), '/api/messages', {
    tool:'ask_user',input:{question:'用哪个例子？',options:[{label:'掷骰子 $n=6$'},{label:'抽样'}]},
  });
  const secondQuestion = app.store.getMessage(teacher.id,cardOnly.assistantMessageId);
  assert.equal(secondQuestion.text,'');
  await page.getByRole('form',{name:'用哪个例子？'}).waitFor();
  await composer.fill('我们先看掷硬币，稍后再用其他例子。');
  await runAfterClick(()=>send.tap(), '/api/messages', {text:'可以，我们从一次公平掷硬币开始。'});
  assert.equal((await nativeState()).questions[sessionId],undefined);
  await page.getByRole('form',{name:'用哪个例子？'}).waitFor({state:'hidden'});
  const closed = page.getByRole('region',{name:'用哪个例子？'});
  await closed.getByText('提问已结束').waitFor();
  assert.equal(await closed.locator('.katex annotation').textContent(),'n=6');
  report.checks.push('纯提问卡是已完成的老师回复，直接发消息也可接续并关闭原生提问');

  const restricted=await page.request.post(base+'/api/settings/agent-access',{data:{previousMode:'workspace-write',mode:'read-only'}});
  assert.equal(restricted.status(),200);
  await composer.fill('请画一个两类样本的计数对照图。');
  const chart = await runAfterClick(()=>send.tap(), '/api/messages', [
    {tool:'show_view',input:{title:'样本计数',view:{type:'chart',kind:'bar',categories:['甲','乙'],series:[{name:'人数',values:[2,5]}]}}},
    {text:'甲类为 2 人，乙类为 5 人。'},
  ]);
  const chartMessage = app.store.getMessage(teacher.id,chart.assistantMessageId);
  assert.equal(chartMessage.views[0].interactive,false);
  const chartView = page.getByRole('group',{name:'样本计数'});
  await chartView.locator('svg[role=img]').waitFor();
  await chartView.getByRole('button',{name:'图表选项'}).tap();
  await chartView.getByRole('menuitem',{name:'以表格查看'}).tap();
  await chartView.getByRole('table').getByText('乙',{exact:true}).waitFor();
  assert.equal((await nativeState()).views[sessionId],undefined);
  report.checks.push('收紧本机权限后只读 show_view 仍可复用上游图表与表格切换');

  await composer.fill('给我一个半径计算器，并问我想看哪种推导。');
  const viewRun=await runAfterClick(()=>send.tap(), '/api/messages', {
    tool:'show_view',input:{title:'选定半径和推导',view:{type:'stack',children:[
      {type:'slider',id:'radius',label:'半径',min:1,max:5,step:1,value:2},
      {type:'metric',label:'平方',value:{'=':'radius * radius'}},
      {type:'form',id:'reason',fields:[{id:'method',label:'想看的推导'}],submitLabel:'继续推导'},
    ]}},
  });
  const viewCard=app.store.getMessage(teacher.id,viewRun.assistantMessageId).views[0];
  assert.equal((await nativeState()).views[sessionId].id,viewCard.id);
  const calculator=page.getByRole('group',{name:'选定半径和推导'});
  const slider=calculator.getByRole('slider',{name:'半径'});
  await slider.press('End');
  await calculator.getByText('25',{exact:true}).waitFor();
  await calculator.getByRole('textbox',{name:'想看的推导'}).fill('从面积比开始');
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  const invalidView = await page.request.post(base+'/api/messages',{data:{teacherId:teacher.id,viewAnswer:{id:viewCard.id,action:'wrong',values:{}}}});
  assert.equal(invalidView.status(),422);
  await page.screenshot({path:path.join(directory,'view.png'),animations:'disabled'});
  const viewAnswer=await runAfterClick(()=>calculator.getByRole('button',{name:'继续推导'}).tap(), '/api/messages',
    {text:'我们从面积比开始，半径是 5。'});
  const viewResponse=answerBlock(requests.at(-1),viewCard.id);
  assert.equal(viewResponse.tool,'show_view');
  assert.deepEqual(viewResponse.answers[0].values,{fields:{method:'从面积比开始'},inputs:{radius:5}});
  assert.equal(app.store.getMessage(teacher.id,viewAnswer.userMessageId).viewAnswer.id,viewCard.id);
  assert.equal((await nativeState()).views[sessionId],undefined);
  await page.reload();
  await calculator.getByText('25',{exact:true}).waitFor();
  assert.equal(await slider.inputValue(),'5');
  assert.equal(await slider.isDisabled(),true);
  report.checks.push('计算器随输入即时更新，表单沿原生协议提交，刷新后按实际答案回显');

  assert.deepEqual(errors,[]);
  report.passed = true;
  console.log(directory);
} catch (error) {
  Object.assign(report, {passed:false,failure:error.message});
  await page?.screenshot({path:path.join(directory,'failure.png')}).catch(()=>{});
  throw error;
} finally {
  await writeFile(path.join(directory,'evidence.json'),JSON.stringify({...report,errors},null,2));
  await browser?.close();
  await app?.close();
  provider.closeAllConnections();
  await new Promise(resolve=>provider.close(resolve));
}
