// Explicit live-model acceptance. All new courses, turns and screenshots belong
// to a fresh workspace under test-results. Students' workspaces are never opened.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server/app.mjs';
import {ROOT} from '../server/config.mjs';

const cases = [
  {
    id:'probability', course:'连续型随机变量', name:'练习四.md',
    source:'第 4 题\n\n设随机变量 $X$ 的概率密度为 $f_X(x)=2x$（$0<x<1$），其余处为 $0$。令 $Y=1-X^2$。求 $Y$ 的分布函数和概率密度。',
    questions:['这道题我写到 P(X≤√(1−y))，算出来的分布函数越往后越小。能从头带我把这题做完吗？','我想追问刚才的不等号：为什么移项时要翻过来，而开平方以后方向又保持了？'],
  },
  {
    id:'reading', course:'小说细读', name:'阅读练习.md',
    source:'第 8 题\n\n读下面这段话：\n\n“最后一班车开走了。我把伞收拢，又缓缓撑开，仍站在空站牌下。”\n\n比较“又缓缓撑开”和“仍站在”这两处措辞，结合前后的动作变化说明人物当时的心境。',
    questions:['我只会写“他很着急”，这算是有依据的答案吗？能带我把这道阅读题做完整吗？','为什么“仍”能支持他还不愿走，却不能据此确定他在等哪一个人？'],
  },
];
const selectedSource=process.argv.indexOf('--q7-source');
if(selectedSource>=0){
  const filePath=process.argv[selectedSource+1];
  assert.ok(filePath,'--q7-source 后请提供含第七题的原作业 PDF 或题面文本文件。');
  await fs.access(filePath);
  cases.splice(0,cases.length,{
    id:'gamma-beta',course:'概率推导',name:path.basename(filePath),filePath,
    questions:['作业第七题这里我有点卡。雅可比到底是对谁求导？能和我一起把这道题做一遍吗？'],
  });
}
const scratch=path.join(ROOT,'test-results','board-language');
await fs.mkdir(scratch,{recursive:true});
const dir=await fs.mkdtemp(path.join(scratch,'live-'));
const app=await createApp({port:0,dataDir:path.join(dir,'workspace'),mock:false});
const base=await app.listen();
process.env.PLAYWRIGHT_BROWSERS_PATH ||= path.join(ROOT,'.tools/browsers');
const {chromium}=createRequire(import.meta.url)(path.join(ROOT,'.tools/node_modules/playwright'));
let browser;
const report={model:app.config.model,cases:{}};
const save=(file,value)=>fs.writeFile(path.join(dir,file),JSON.stringify(value,null,2));
async function api(route,body){
  const response=await fetch(base+route,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const value=await response.json();assert.ok(response.ok,value.error || route);return value;
}
async function waitRun(id){
  const end=Date.now()+app.config.timeoutMs+20000;
  while(Date.now()<end){
    const run=await api('/api/runs/'+id);
    if(['complete','error','cancelled','interrupted'].includes(run.status))return run;
    await delay(500);
  }
  throw Error('等待本轮结束超时：'+id);
}
function pageBody(board){
  return board.pages.find(page=>page.id===board.currentPageId);
}
function written(page){
  return page.blocks.map(block=>block.markdown || block.html || '').join('\n');
}
// Compare the actual upstream answer with the saved student-facing message.
// Raw tool arguments and working messages stay inside the isolated session.
async function reviewPublicReply(run,reply){
  const witness=run.evidence.findLast(event=>event.status==='assistant_step' && event.kind==='reply');
  assert.ok(witness,'本轮没有公开答复的上游消息回执。');
  const sessions=path.join(dir,'workspace','harness','sessions');
  const files=await fs.readdir(sessions,{recursive:true});
  const log=files.find(file=>file.endsWith(path.join(witness.sessionId,'session.v4.jsonl')));
  assert.ok(log,'没有找到这位老师独立的上游会话记录。');
  const raw=await fs.readFile(path.join(sessions,log),'utf8');
  const messages=raw.trim().split('\n').map(JSON.parse).filter(event=>event.type==='assistant/message').map(event=>event.data);
  const current=messages.filter(item=>item.turn===witness.turn).map(item=>item.message.content);
  const text=blocks=>blocks.filter(block=>block.type==='text').map(block=>block.text).join('\n').trim();
  const final=messages.find(item=>item.message.id===witness.messageId)?.message.content;
  assert.ok(final,'上游没有独立的最终教学答复。');
  return {sameAsFinal:text(final)===reply.trim(),finalLength:text(final).length,sessionId:witness.sessionId,messageId:witness.messageId,
    workingTextLength:current.filter(blocks=>blocks.some(block=>block.type==='tool-call')).reduce((sum,blocks)=>sum+text(blocks).length,0)};
}
function compact(source){
  return source.replace(/[\s`$*_{}\\^]/g,'').replaceAll('²','2');
}
// These checks describe the two authored exercises, not rules for every teacher.
// Keep all observations in the report so the reviewer can read the actual turns.
function inspect(spec,first,follow){
  const findings=[];
  const firstWork=pageBody(first.board).blocks.find(block=>block.boardRole==='work')?.markdown || '';
  const bothReplies=first.reply+'\n'+follow.reply;
  if(!first.publicReply.sameAsFinal || !follow.publicReply.sameAsFinal)findings.push('学生看到的回复与最终教学答复不一致。');
  if(/(?:左边|左侧|左栏)(?:的|这块)?黑板/.test(bothReplies))findings.push('聊天把桌面版右侧黑板说成了左侧。');
  if(spec.id==='probability'){
    const headings=firstWork.split('\n').filter(line=>/^\s*(?:\*\*|#{1,6}\s+)\s*(?:\d+[.、)）]\s*)?(?:先定|先求|先看|对.*解出|用.*积出|分段写出|写出|解出)/.test(line));
    if(headings.length>=2)findings.push('定量推导仍有多处教学指令式标题。');
    if(/\\int/.test(first.reply) && /\\frac\s*\{d[Xx]\}\s*\{d[Yy]\}/.test(first.reply))findings.push('聊天同时重做了积分和另一套换元验算。');
    if(/分母处/.test(first.reply))findings.push('题中的积分没有分母，口头解说引入了错误对象。');
    if(/(?:横坐标|横轴|区间)(?:的)?长度(?:就)?是\s*\\?[(\[$]*F/.test(follow.reply))findings.push('把区间长度误说成具有非均匀密度的概率。');
  }else{
    const claims=firstWork.split(/[。！？\n]/);
    if(claims.some(claim=>/(?:自己|他)(?:等的|等待的)(?:那个)?人(?:不会来|来不了|再也不会来)/.test(claim) && !/不能(?:认定|断言|推出|确定)|无法|没有(?:依据|证据)/.test(claim)))findings.push('书面作答把等某人当作原文已知的情节。');
    if(/不能只写[“「‘]?他很着急|这也是这类题的做法|答题时(?:先|要|请)/.test(firstWork))findings.push('对学生原答案的批改或一般作答建议进入了要交的书面答案。');
  }
  if(follow.tools.includes('board_solve'))findings.push('追问时重复提交了同一道题。');
  if(pageBody(follow.board).blocks.some(block=>block.type==='widget'))findings.push('短概念追问引入额外教具，需要核对其学习作用及量值。');
  return findings;
}
function checkFirst(spec,turn){
  const page=pageBody(turn.board),text=written(page);
  assert.deepEqual(page.blocks.slice(0,2).map(b=>b.boardRole),['statement','work']);
  const statement=page.blocks[0].markdown,work=page.blocks[1].markdown,flat=compact(statement);
  assert.ok(turn.tools.includes('board_solve'),'完整新题必须真正调用解题板书工具。');
  assert.ok(page.blocks.every(b=>b.type!=='widget'),'这两道短书面练习不需要教具。');
  assert.doesNotMatch(text,/先定位你卡|你可以试|你先想|你卡在|轮到你|现在请你|你能不能说说/);
  if(spec.id==='probability'){
    assert.match(flat,/2x/);assert.match(flat,/1[-−]X2/i);
    assert.match(statement,/其余|其他|其它|域外|else|otherwise/i);
    assert.match(statement,/分布函数/);assert.match(statement,/密度/);assert.match(flat,/0<x<1|[（(]0[,，]1[）)]/i);
    assert.match(work,/sqrt|√/);assert.match(work,/F[_\s{(]/);assert.match(work,/f[_\s{(]/);
    assert.ok(turn.rendered.formulas>=5,'应留下题设以外的连续算式。');
    assert.match(turn.reply,/不等|反向|反转|方向|递减|单调/);
  }else{
    assert.ok(flat.includes('最后一班车开走了。我把伞收拢，又缓缓撑开，仍站在空站牌下。'),'短原文应完整可读。');
    assert.match(statement,/比较|结合|说明/);assert.match(work,/撑开/);assert.match(work,/仍/);
    assert.match(text,/心境|心理|心情|内心/);
    assert.match(turn.reply,/着急|焦急/);
  }
}
async function classroom(spec){
  const result={source:spec.source,filename:spec.name,questions:spec.questions,turns:[]};
  report.cases[spec.id]=result;
  const {teacher}=await api('/api/courses',{name:spec.course});
  const page=await browser.newPage({viewport:{width:1440,height:960}});
  try{
    await page.goto(base+'/#chat/'+encodeURIComponent(teacher.id));
    await page.getByRole('button',{name:'添加附件或引用'}).click();
    const picking=page.waitForEvent('filechooser');
    await page.getByRole('option',{name:'上传附件'}).click();
    await (await picking).setFiles(spec.filePath || {name:spec.name,mimeType:'text/markdown',buffer:Buffer.from(spec.source)});
    await page.locator('#attachment-tray [data-remove-attachment]').waitFor();
    for(const [i,question] of spec.questions.entries()){
      await page.getByLabel('给老师发消息').fill(question);
      const sent=page.waitForResponse(r=>r.url()===base+'/api/messages' && r.request().method()==='POST');
      await page.getByRole('button',{name:'发送消息'}).click();
      const {runId}=await (await sent).json();
      const runs=[await waitRun(runId)];
      if(runs[0].status==='error' && /stream|transport|network|工具参数/i.test(runs[0].error || '')){
        const retry=await api('/api/runs/'+runId+'/retry',{});
        runs.push(await waitRun(retry.runId));
      }
      const run=runs.at(-1);
      const detail=await api('/api/teachers/'+encodeURIComponent(teacher.id)+'?summary=1');
      const submission=detail.messages.find(m=>m.id===runs[0].userMessageId);
      assert.deepEqual(submission.attachments.map(file=>file.name),i===0?[spec.name]:[]);
      assert.deepEqual(submission.references,[],'整份上传应保留文件身份，不能编造页码、选区或学生批注。');
      if(i===0)result.attachment={name:submission.attachments[0].name,sha256:submission.attachments[0].sha256};
      const reply=detail.messages.find(m=>m.id===run.assistantMessageId)?.text || '';
      const turn={runs:runs.map(({id,status,error,evidence,usage})=>({id,status,error,evidence,usage})),question,reply,board:detail.board,
        tools:runs.flatMap(attempt=>(attempt.evidence || []).filter(e=>e.type==='tool'&&e.status==='started').map(e=>e.name))};
      result.turns.push(turn);
      await save(spec.id+'.json',result);
      assert.equal(run.status,'complete',run.error);
      assert.ok(reply.trim());
      turn.publicReply=await reviewPublicReply(run,reply);
      await page.reload();
      await page.locator('[data-message-id="'+run.assistantMessageId+'"]').waitFor();
      await page.locator('#board-host .board-prose').first().waitFor();
      turn.rendered={
        formulas:await page.locator('#board-host .katex').count(),
        invalid:await page.locator('#board-host .math-invalid').count(),
      };
      await page.screenshot({path:path.join(dir,spec.id+'-'+(i+1)+'.png')});
      assert.equal(turn.rendered.invalid,0);
      await save(spec.id+'.json',result);
    }
    const [first,follow]=result.turns;
    if(spec.id==='gamma-beta'){
      const blocks=pageBody(first.board).blocks;
      assert.deepEqual(blocks.slice(0,2).map(b=>b.boardRole),['statement','work']);
      assert.ok(first.publicReply.sameAsFinal && first.tools.includes('board_solve'));
      assert.ok(blocks.every(block=>block.type!=='widget'));
      const statement=blocks[0].markdown,work=blocks[1].markdown;
      assert.match(statement,/独立/);assert.match(statement,/Ga|伽马|Gamma|Γ/);assert.match(statement,/Be|贝塔|Beta|Β/);
      assert.match(work,/Gamma|伽马|Γ/);assert.match(work,/0\s*<\s*v\s*<\s*1|v.{0,16}[（(]0,\s*1[）)]/i);
      assert.match(work,/v[mM]atrix|det|partial|行列式/);assert.match(work,/B\(|Be|贝塔|Beta/);assert.match(work,/独立|perp/);
      assert.match(first.reply,/雅可比|行列式|面积/);
      result.findings=[];
      if(/如果方向写反了但取了绝对值，结论也仍然正确|哪个方向都行，只要记得取绝对值/.test(first.reply))result.findings.push('正向与逆向的雅可比互为倒数，仅取绝对值不能互换。');
      if(/那是.{0,8}1\/J.{0,8}即.{0,8}1\/u/.test(first.reply))result.findings.push('J=-u 时，带符号的 1/J 是 −1/u。');
      if(/(?:约定[：:]|伽马密度取)/.test(statement))result.findings.push('自行补的 Gamma 参数化约定应放进作答，原题没有这句话。');
      assert.deepEqual(result.findings,[],result.findings.join('\n'));
      result.passed=true;
      return;
    }
    result.findings=inspect(spec,first,follow);
    checkFirst(spec,first);
    assert.equal(follow.board.currentPageId,first.board.currentPageId,'追问应沿用原页。');
    assert.equal(follow.board.pages.length,first.board.pages.length,'一个口头追问不应增加重复题页。');
    assert.deepEqual(result.findings,[],result.findings.join('\n'));
    result.passed=true;
  }finally{await save(spec.id+'.json',result);await page.close();}
}
try{
  console.log('隔离试教目录',dir);
  assert.equal(app.config.mock,false);
  assert.ok(app.config.configured,'请为隔离试教设置 MINDALONG_API_KEY 或 MINDALONG_API_KEY_FILE。');
  browser=await chromium.launch();
  const outcomes=await Promise.allSettled(cases.map(classroom));
  for(const [i,outcome] of outcomes.entries())if(outcome.status==='rejected')report.cases[cases[i].id].error=outcome.reason.message;
  assert.ok(outcomes.every(outcome=>outcome.status==='fulfilled'),outcomes.map(outcome=>outcome.reason?.message).filter(Boolean).join('\n'));
}finally{
  await save('report.json',report);
  await browser?.close();await app.close();
}
