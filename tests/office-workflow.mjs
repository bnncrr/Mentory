import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, readFile, readdir, stat, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {PNG} from 'pngjs';
import {createApp} from '../server/app.mjs';
import {respond} from './fixtures/anthropic-wire.mjs';

const testParent = resolve('test-results');
await mkdir(testParent, {recursive: true});
const root = await mkdtemp(join(testParent, 'mentory-office-'));
const dataDir = join(root, 'learning');
const manifestPath = resolve('.runtime/office/.venv/mentory-office.json');
await stat(manifestPath).catch(() => {
  throw new Error('请先运行 scripts/setup-office.sh，创建伴知本项目的 Office 测试环境。');
});
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const skill = name => ({tool: 'skill', input: {name}});
const bash = (description, command) => ({tool: 'bash', input: {description, command, timeoutMs: 120_000}});
const toolResults = messages => messages.flatMap(message => message.content ?? []).filter(block => block?.type === 'tool_result');
const receiptText = receipt => typeof receipt?.content === 'string'
  ? receipt.content
  : receipt?.content?.map(block => block.text).join('\n') ?? '';

const timeline = [];
const faults = [];
let plan;
const model = createServer(async (req, res) => {
  try {
    if (!req.url.endsWith('/messages')) return res.end('{"data":[{"id":"deepseek-flash"}]}');
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    const tools = body.tools?.map(tool => tool.name) ?? [];
    if (!plan || !tools.length || !JSON.stringify(body.messages).includes(plan.prompt)) {
      return respond(res, {text: 'Office 测试连接。'});
    }
    const receipt = toolResults(body.messages).at(-1);
    const previous = plan.steps[plan.cursor - 1];
    if (previous) {
      assert.ok(receipt, previous.label + ' 缺少真实回执');
      const text = receiptText(receipt);
      timeline.push({mode:plan.mode, step:previous.label, error:receipt.is_error === true,
        text:text.replaceAll(resolve('.'), '<checkout>').replaceAll(root, '<run>')});
      previous.verify?.(text, receipt);
    }
    const next = plan.steps[plan.cursor++];
    if (!next) return respond(res, {text: '已核对这次 Office 试验的真实工具回执。'});
    const command = next.call();
    assert.ok(tools.includes(command.tool), '模型没有收到 ' + command.tool);
    respond(res, command);
  } catch (error) {
    faults.push((plan?.steps[plan.cursor - 1]?.label ?? 'Office fixture') + ' · ' + error.message);
    res.writeHead(500, {'content-type': 'application/json'});
    res.end('{"error":{"type":"api_error","message":"Office fixture assertion failed"}}');
  }
});
await new Promise(done => model.listen(0, '127.0.0.1', done));

const documents = ['trial.docx', 'trial.xlsx', 'trial.pptx'];
const program = [
  'from docx import Document',
  'from openpyxl import Workbook, load_workbook',
  'from pptx import Presentation',
  'doc = Document()',
  'doc.add_heading("Mentory trials", 0)',
  'doc.add_paragraph("Draft total")',
  'doc.save("trial.docx")',
  'doc = Document("trial.docx")',
  'doc.paragraphs[1].runs[0].text = "Verified total 55."',
  'doc.save("trial.docx")',
  'book = Workbook()',
  'sheet = book.active',
  'sheet.title = "Trials"',
  'sheet.append(["Trial", "Value"])',
  'sheet.append(["A", 16])',
  'sheet.append(["B", 38])',
  'sheet.append(["Total", "=SUM(B2:B3)"])',
  'book.save("trial.xlsx")',
  'book = load_workbook("trial.xlsx")',
  'book["Trials"]["B2"] = 17',
  'book.save("trial.xlsx")',
  'slides = Presentation()',
  'slide = slides.slides.add_slide(slides.slide_layouts[1])',
  'slide.shapes.title.text = "Trial results"',
  'slide.placeholders[1].text = "Draft"',
  'slides.save("trial.pptx")',
  'slides = Presentation("trial.pptx")',
  'slides.slides[0].placeholders[1].text = "Verified 55"',
  'slides.save("trial.pptx")',
  'assert Document("trial.docx").paragraphs[1].text == "Verified total 55."',
  'assert load_workbook("trial.xlsx")["Trials"]["B2"].value == 17',
  'assert Presentation("trial.pptx").slides[0].placeholders[1].text == "Verified 55"',
  'print("office creation and edit verified")',
  '',
].join('\n');
const audit = [
  'from openpyxl import load_workbook',
  'assert load_workbook("recalculated.xlsx")["Trials"]["B4"].value == "=SUM(B2:B3)"',
  'assert load_workbook("recalculated.xlsx", data_only=True)["Trials"]["B4"].value == 55',
  'print("formula retained, cached total=55")',
  '',
].join('\n');

let app;
try {
  app = await createApp({dataDir, port:0, model:'deepseek-flash', lessonReview:false,
    baseUrl:'http://127.0.0.1:' + model.address().port,
    snapshotService:{capture:async (draft, {id}) => ({id, pageId:draft.pageId, board:draft.board})}});
  const origin = await app.listen();
  async function api(route, input) {
    const response = await fetch(origin + route, input && {
      method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(input),
    });
    const value = await response.json();
    assert.equal(response.ok, true, value.error ?? route);
    return value;
  }
  async function run(mode, prompt, steps) {
    plan = {mode, prompt, steps, cursor:0};
    const {runId} = await api('/api/messages', {teacherId:teacher.id, text:prompt});
    const deadline = Date.now() + 75_000;
    for (;;) {
      assert.deepEqual(faults, []);
      const run = await api('/api/runs/' + runId);
      if (['complete','error','interrupted','cancelled'].includes(run.status)) {
        assert.equal(run.status, 'complete', run.error);
        assert.equal(plan.cursor, steps.length + 1);
        plan = undefined;
        return run;
      }
      assert.ok(Date.now() < deadline, 'Office 工具轮次超时');
      await delay(80);
    }
  }
  async function mode(previousMode, next) {
    const deadline = Date.now() + 15000;
    for (;;) {
      const response = await fetch(origin + '/api/settings/agent-access', {method:'POST',
        headers:{'content-type':'application/json'}, body:JSON.stringify({mode:next, previousMode})});
      const value = await response.json();
      if (response.ok) {
        assert.equal(value.mode, next);
        break;
      }
      assert.equal(response.status, 409, value.error);
      assert.ok(Date.now() < deadline, 'Office 上一轮尚在写入');
      await delay(40);
    }
  }

  const {course, teacher} = await api('/api/courses', {name:'Office 合成材料'});
  assert.equal((await api('/api/settings/agent-access')).mode, 'workspace-write');
  let python, officeNode, officeKit;
  const pythonCommand = code => `${quote(python)} - <<'PY'\n${code}PY`;
  const kit = arguments_ => [quote(officeNode), quote(officeKit), arguments_].join(' ');
  const verification = await run('workspace-write','用合成的实验数字做一组文档并核对 Office 交付。', [
    {label:'本机 Office 依赖', call:() => ({tool:'load_workspace_dependencies', input:{}}),
      verify(text) {
        const paths = JSON.parse(text);
        assert.equal(paths.pythonDistributions['python-docx'], '1.2.0');
        assert.equal(paths.pythonDistributions.openpyxl, '3.1.5');
        python = paths.python;
        assert.equal(paths.node, process.execPath);
      }},
    {label:'Word 创作技能', call:() => skill('office-docx'), verify:text => assert.match(text, /python-docx/)},
    {label:'Excel 创作技能', call:() => skill('office-xlsx'), verify:text => assert.match(text, /openpyxl/)},
    {label:'PowerPoint 创作技能', call:() => skill('office-pptx'), verify:text => assert.match(text, /python-pptx/)},
    {label:'创建和编辑三种源件', call:() => bash('创建合成文档、表格与演示文稿并编辑后重开', pythonCommand(program)),
      verify:text => assert.match(text, /office creation and edit verified/)},
    {label:'Office 渲染技能', call:() => skill('office-render'),
      verify(text) {
        const start = text.indexOf('{\n  "libreofficeKit"');
        const paths = JSON.parse(text.slice(start, text.lastIndexOf('}') + 1)).libreofficeKit;
        officeNode = paths.node;
        officeKit = paths.cli;
      }},
    {label:'渲染 Word 页', call:() => bash('用锁定 LibreOffice Kit 渲染 Word 页', kit('render --input trial.docx --output-dir preview --pages 1')),
      verify:text => assert.match(text, /manifest\.json|\.png/)},
    {label:'转换 Word 为 PDF', call:() => bash('用同一 LibreOffice Kit 导出 PDF', kit('convert --input trial.docx --output trial.pdf')),
      verify:text => assert.match(text, /trial\.pdf/)},
    {label:'重算 Excel 缓存', call:() => bash('用同一 LibreOffice Kit 重算工作簿', kit('recalculate --input trial.xlsx --output recalculated.xlsx')),
      verify:text => assert.match(text, /recalculated\.xlsx/)},
    {label:'核对 Excel 公式与缓存', call:() => bash('重开工作簿核对公式和缓存', pythonCommand(audit)),
      verify:text => assert.match(text, /cached total=55/)},
    {label:'交付 Word 源件', call:() => ({tool:'deliver_file', input:{path:'trial.docx', description:'已重开校验的合成实验文档'}}),
      verify:text => assert.match(text, /trial\.docx/)},
  ]);

  const source = join(course.workDir, documents[0]);
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const docBytes = await readFile(source);
  assert.ok(docBytes.length > 10_000);
  for (const filename of documents.slice(1)) assert.ok((await stat(join(course.workDir, filename))).size > 0);
  assert.equal((await readFile(join(course.workDir,'trial.pdf'))).subarray(0,5).toString(), '%PDF-');
  const previews = await readdir(join(course.workDir,'preview'), {recursive:true});
  const pageName = previews.find(name => name.endsWith('.png'));
  assert.ok(pageName, 'LibreOffice Kit did not render a PNG page');
  const page = PNG.sync.read(await readFile(join(course.workDir,'preview',pageName)));
  const ink = Array.from(page.data).some((value, index) => index % 4 !== 3 && value < 240 &&
    page.data[index - index % 4 + 3] > 0);
  assert.ok(page.width > 300 && page.height > 300 && ink, '实际渲染页为空白');
  const state = await api('/api/teachers/' + teacher.id);
  const attached = state.messages.find(message => message.id === verification.assistantMessageId)?.attachments?.[0];
  assert.equal(attached.name, 'trial.docx');
  const download = await fetch(origin + attached.url);
  assert.equal(download.ok, true);
  assert.equal(digest(Buffer.from(await download.arrayBuffer())), digest(docBytes));

  await mode('workspace-write', 'read-only');
  await run('read-only','测试只读 Office 会话是否仍能计算且拒绝改写。', [
    {label:'查询环境仍可用', call:() => ({tool:'load_workspace_dependencies', input:{}}),
      verify:text => assert.match(text, /python-docx/)},
    {label:'只读打开 Word', call:() => bash('用 Python 读取现有 Word', pythonCommand('from docx import Document\nprint(Document("trial.docx").paragraphs[1].text)\n')),
      verify:text => assert.match(text, /Verified total 55/)},
    {label:'拒绝覆盖 Word', call:() => bash('试写合成 Word 以验证只读限制', pythonCommand('from docx import Document\nDocument().save("trial.docx")\n')),
      verify:text => assert.match(text, /permission denied|operation not permitted|read-only file system/i)},
    {label:'拒绝另存 PDF', call:() => bash('试导出新的合成 PDF 以验证只读限制', kit('convert --input trial.docx --output denied.pdf')),
      verify:(text, receipt) => assert.ok(receipt.is_error || /exit code|permission denied|read-only|operation not permitted/i.test(text))},
  ]);
  assert.equal(digest(await readFile(source)), digest(docBytes));
  await assert.rejects(stat(join(course.workDir,'denied.pdf')), {code:'ENOENT'});
  const report = {passed:true, kit:'0.1.5', engine:'wasm', pythonDistributions:JSON.parse(await readFile(manifestPath)).pythonDistributions,
    checked: {formats:documents, pdfHeader:true, preview:{width:page.width,height:page.height,containsInk:ink},
      spreadsheetFormula:'=SUM(B2:B3)', cachedValue:55, deliveredDocxSHA256:digest(docBytes), readOnlyDeniedWrites:true}, timeline};
  await writeFile(join(root,'result.json'), JSON.stringify(report,null,2)+'\n');
  console.log(join(root,'result.json'));
} finally {
  await app?.close();
  model.closeAllConnections();
  await new Promise(done => model.close(done));
}
