import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import {PNG} from 'pngjs';
import {createApp} from '../server/app.mjs';
import {indexCourseWorkspace} from '../server/source-collections.mjs';
import {renderingFixtures} from './fixtures/rendering-fixtures.js';
const root=path.resolve('.'),dir=path.join(root,'test-results/rendering',String(Date.now()));await fs.mkdir(dir,{recursive:true});process.env.PLAYWRIGHT_BROWSERS_PATH=path.join(root,'.tools/browsers');
const require=createRequire(import.meta.url),{chromium}=require('../.tools/node_modules/playwright');
const httpServer=createServer();
const app=await createApp({port:0,dataDir:path.join(dir,'data'),mock:true,httpServer});let browser;
const fixtureRoutes=new Map(await Promise.all(['rendering.html','rendering-surfaces.html','rendering-fixtures.js','widget-rendering-fixture.js'].map(async name=>[
 '/'+name,{body:await fs.readFile(path.join(root,'tests/fixtures',name)),type:name.endsWith('.html')?'text/html':'text/javascript'},
])));
httpServer.on('request',(request,response)=>{
 const fixture=fixtureRoutes.get(request.url);
 if(!fixture){app.handleRequest(request,response);return;}
 response.writeHead(200,{'content-type':fixture.type+'; charset=utf-8'});
 response.end(fixture.body);
});
const result={startedAt:new Date().toISOString(),fixtures:[],checks:[],errors:[]};
const inlineBaselineOffsets = formulas => formulas.evaluateAll(elements => elements.map(el => {
 const baselineMarker = () => {
   const mark = document.createElement('span');
   mark.style.cssText = 'display:inline-block;width:0;height:0;padding:0;vertical-align:baseline';
   return mark;
 };
 const equation = baselineMarker(), prose = baselineMarker();
 el.querySelector('.katex-html .base').append(equation);
 el.after(prose);
 try{return equation.getBoundingClientRect().top - prose.getBoundingClientRect().top;}
 finally{equation.remove();prose.remove();}
}));
async function assertVisibleFractionRules(page, rules, label) {
 const boxes = await rules.evaluateAll(elements=>elements.map(element=>element.getBoundingClientRect().toJSON()));
 assert.equal(boxes.length,4,`${label} 嵌套分式和行内分式都已排版`);
 const bitmap = PNG.sync.read(await page.screenshot({scale:'css'}));
 const darkestRows = boxes.map(({left,top,width,height})=>{
   const firstX = Math.ceil(left + width / 4), lastX = Math.floor(left + 3 * width / 4);
   const centerY = Math.floor(top + height / 2);
   assert.ok(firstX>=0 && firstX<=lastX && lastX<bitmap.width && centerY>0 && centerY+1<bitmap.height);
   let darkest = 0;
   for(let y=centerY-1;y<=centerY+1;y++) {
     let darkness = 255;
     for(let x=firstX;x<=lastX;x++) {
       const index = (y * bitmap.width + x) * 4;
       const [red,green,blue] = bitmap.data.subarray(index,index + 3);
       darkness = Math.min(darkness,255 - (red + green + blue) / 3);
     }
     darkest = Math.max(darkest,darkness);
   }
   return darkest;
 });
 assert.ok(darkestRows.every(darkness=>darkness>=110),`${label} 分数横线对比度 ${darkestRows.join(', ')}`);
}
try {
 const base=await app.listen();browser=await chromium.launch({headless:true});const context=await browser.newContext({viewport:{width:1200,height:1000},permissions:['clipboard-read','clipboard-write']});const page=await context.newPage();page.on('pageerror',e=>result.errors.push(e.message));
 await page.goto(base+'/rendering.html');await page.waitForFunction(()=>window.__RENDERING_FIXTURES_READY__);await page.evaluate(()=>document.fonts.ready);
 for(const fixture of renderingFixtures){const scope=page.locator(`[data-fixture="${fixture.id}"] .message-content`);const math=await scope.locator('.katex').count(),pending=await scope.locator('.math-pending').count(),invalid=await scope.locator('.math-invalid').count();assert.equal(math,fixture.mathCount,`${fixture.id}: actual math count`);assert.equal(pending,fixture.pendingCount||0,`${fixture.id}: pending`);assert.equal(invalid,fixture.invalidCount||0,`${fixture.id}: invalid`);assert.ok(!(await scope.innerText()).includes('MINDALONGMATH'),'数学占位符不得泄漏');if(fixture.strongCount!==undefined)assert.equal(await scope.locator('strong').count(),fixture.strongCount,fixture.id);result.fixtures.push({id:fixture.id,math,pending,invalid});}
 result.checks.push('常见公式、金额、代码保护及流式夹具逐项核对');
 await page.evaluate(async () => {
   const {renderMarkdown} = await import('/markdown.js');
   const host = document.createElement('section');
   host.id = 'inline-baseline-fixture';
   host.className = 'message-content';
   host.innerHTML = renderMarkdown(String.raw`若 $x_i^2$ 存在，就往下推。

若 $\dfrac{1}{\dfrac{a}{b}}$ 存在，就往下推。`);
   document.body.append(host);
   await document.fonts.ready;
 });
 const inline = page.locator('#inline-baseline-fixture .mindalong-math');
 const longInline = page.locator('[data-fixture="long-formula"] .mindalong-math');
 const offsets = await inlineBaselineOffsets(inline);
 assert.equal(offsets.length,2);
 assert.ok(offsets.every(offset=>Math.abs(offset)<0.5),`公式与中文正文基线的偏差 ${offsets.join(', ')} px`);
 assert.ok(await longInline.evaluate(el=>el.scrollWidth>el.clientWidth),'长行内公式仍在自身区域滚动');
 assert.ok((await inlineBaselineOffsets(longInline)).every(offset=>Math.abs(offset)<0.5));
 await inline.first().press('Enter');
 const enlarged = page.getByRole('dialog',{name:'公式阅读'});
 await enlarged.getByRole('button',{name:'关闭公式阅读'}).click();
 assert.equal(await inline.first().evaluate(el=>el===document.activeElement),true);
 result.checks.push('中文行内上下标、嵌套分式和可滚动长式共享正文基线，键盘可打开并返回公式');
 const powers=page.locator('[data-fixture="bare-power"] .mindalong-math');
 assert.deepEqual(await powers.evaluateAll(elements=>elements.map(el=>el.dataset.tex)),['9^{1/2}','x^{-2}','8^{1/3}']);
 const literalPower=page.locator('[data-fixture="bare-power-literals"] .message-content');
 assert.equal(await literalPower.getByRole('link',{name:'用 8^{1/3} 打开'}).getAttribute('href'),'https://example.org/test');
 assert.ok((await literalPower.innerText()).includes('请保留 8^{1/3}、x^2、var^{2}、y^{word}'));
 assert.equal(await literalPower.locator('pre code').textContent(),'8^{1/3}\n');
 result.checks.push('历史正文中的独立 TeX 数值幂排版，链接、代码与显式转义保留原文');
 const cjk=page.locator('[data-fixture="cjk-strong-boundaries"] .message-content');
 assert.deepEqual((await cjk.locator('strong').allTextContents()).slice(0,3),['考虑「近似」','（API v2）','“例外”']);
 assert.equal(await cjk.locator('strong .katex').count(),1);
 assert.ok(!(await cjk.innerText()).includes('**'));
 const literals=page.locator('[data-fixture="cjk-strong-literals"] .message-content');
 assert.equal(await literals.locator('strong code').innerText(),'2 ** 3');
 assert.match(await literals.innerText(),/\*\*原文\*\* 与未配对的 \*\*开头保留/);
 const literalCopy=await literals.locator('.code-copy').getAttribute('data-code-source');assert.match(decodeURIComponent(literalCopy),/power = 2 \*\* 3\nraw = '\$x\$'/);
 result.checks.push('中文引号紧贴汉字、中英括号、加粗公式、字面星号及可复制代码');
 const code=page.locator('[data-fixture="javascript-code"] .code-block');assert.ok(await code.locator('code .hljs-keyword').count()>0);const expected=decodeURIComponent(await code.getByRole('button',{name:'复制代码'}).getAttribute('data-code-source'));await code.getByRole('button',{name:'复制代码'}).click();const copied=await page.evaluate(()=>navigator.clipboard.readText());assert.equal(copied,expected);assert.ok(copied.includes('    const result'));assert.ok(await code.locator('pre').evaluate(el=>el.scrollWidth>el.clientWidth));result.checks.push('成熟语言高亮、原始缩进精确复制、长行区域内滚动');
 const currency=page.locator('[data-fixture="currency-code"] .message-content');assert.match(await currency.innerText(),/\$5/);assert.equal(await currency.locator('code .katex').count(),0);
 await page.evaluate(async()=>{const {renderMarkdown}=await import('/markdown.js');const host=document.createElement('section');host.id='stream-test';host.className='fixture message-content';document.body.append(host);for(const text of ['已完成 \\(x=2\\)。接着 \\(\\frac{a}{','已完成 \\(x=2\\)。接着 \\(\\frac{a}{b}\\)'])host.innerHTML=renderMarkdown(text,{streaming:true});});assert.equal(await page.locator('#stream-test .katex').count(),2);assert.equal(await page.locator('#stream-test .math-pending').count(),0);result.checks.push('流式半截闭合后完成数学排版，无重复嵌套');
 await page.evaluate(async()=>{const {BoardRenderer}=await import('/board.js');const host=document.createElement('div');host.id='board-fixture';document.body.append(host);const renderer=new BoardRenderer(host,{readOnly:true});renderer.render({version:1,currentPageId:'p',pages:[{id:'p',title:'四类公式与代码',width:1000,height:720,ink:[],notes:[],blocks:[{id:'math',type:'html',html:'<p>中文 $x_i^2$ 与 \\(\\frac{1}{2}\\)</p><p>$$\\int_0^1 x\\,dx$$</p><p>\\[\\begin{cases}x^2&amp;x&gt;0\\\\0&amp;x\\le0\\end{cases}\\]</p><pre><code class="language-python">price = "$5"\nif price:\n    print(price)</code></pre>'}]}]});await renderer.ready();});assert.equal(await page.locator('#board-fixture .katex').count(),4);assert.equal(await page.locator('#board-fixture pre .katex').count(),0);result.checks.push('黑板共享数学渲染，代码语义不被公式吞掉');
 await page.evaluate(()=>window.scrollTo(0,0));await page.screenshot({path:path.join(root,'test-results/05-rendering.png')});
 await page.reload();await page.waitForFunction(()=>window.__RENDERING_FIXTURES_READY__);assert.equal(await page.locator('[data-fixture="four-delimiters"] .katex').count(),4);result.checks.push('刷新回看公式与最终排版一致');
 await page.setViewportSize({width:390,height:844});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth+1));result.checks.push('窄屏长公式与代码不撑破宿主页面');assert.deepEqual(result.errors,[]);
 await page.setViewportSize({width:1200,height:1000});await page.goto(base+'/rendering-surfaces.html');await page.waitForFunction(()=>window.__SURFACE_RENDERING_READY__);
 assert.equal(await page.locator('#proof-board .katex').count(),6);assert.equal(await page.locator('#proof-records .katex').count(),3);assert.equal(await page.locator('#proof-board .code-copy').count(),1);assert.equal(await page.locator('#proof-board .math-invalid').count(),0);
 const frames=page.frames().filter(f=>f.parentFrame());assert.equal(frames.length,2);await frames[0].locator('.katex').first().waitFor();assert.equal(await frames[0].locator('.katex').count(),3);assert.equal(await frames[0].locator('.math-invalid').count(),0);const formulas=await frames[0].locator('annotation[encoding="application/x-tex"]').allTextContents();assert.ok(formulas.some(s=>s==='P(B)>0'));assert.ok(formulas.every(s=>!s.includes('&amp;')&&!s.includes('&gt;')&&!s.includes('&lt;')),'HTML实体不可成为公式可见的amp/gt文本');assert.equal(await frames[0].locator('#step').inputValue(),'3');assert.equal(await frames[1].locator('.katex').count(),3);assert.match(await frames[1].locator('body').innerText(),/\$5/);assert.equal(await frames[1].locator('code .katex').count(),0);assert.equal(await frames[1].locator('[data-openmaic-katex]').count(),0);assert.equal(await frames[1].evaluate(()=>window.fixtureComparison),true);assert.ok(await frames[1].evaluate(()=>window.fixtureLiteral.includes('a<b')&&window.fixtureLiteral.includes('& <tag>')));
 assert.equal(await page.locator('.sheet-heading h2 [data-tex]').getAttribute('data-tex'),String.raw`P(A\mid B)`);
 assert.equal(await page.locator('[data-block-id="widget-proof"] > h3 strong').innerText(),'公式分步');
 assert.equal(await page.locator('[data-block-id="widget-proof"] > h3 [data-tex]').getAttribute('data-tex'),'x_2=8');
 assert.equal(await page.locator('#html-cjk strong').innerText(),'考虑「近似」');
 assert.equal(await page.locator('#html-cjk code').innerText(),'2 ** 3');
 assert.equal(await page.locator('[data-block-id="markdown-proof"] strong').innerText(),'留意「括号」');
 assert.equal(await page.locator('#proof-records strong').first().innerText(),'留意「原答」');
 assert.equal(await frames[0].locator('li strong').innerText(),'检查「条件」');
 assert.equal(await frames[1].locator('#widget-cjk strong').innerText(),'（API v2）');
 await frames[1].locator('#widget-cjk').evaluate(el=>{el.textContent='新结果**「已更新」**可见。';});
 await frames[1].locator('#widget-cjk strong').getByText('「已更新」',{exact:true}).waitFor();
 result.checks.push('HTML/Markdown 黑板、历史学习记录、步骤教具与动态更新的教具正文正确加粗');
 result.checks.push('真实黑板、学生数学文字、学习记录和OpenMAIC沙箱共享排版；公式分步状态恢复且金额代码保护');await page.screenshot({path:path.join(root,'test-results/07-rendering-surfaces.png')});assert.deepEqual(result.errors,[]);
 const {course,teacher}=await app.store.createCourse({name:'排版验收'});
 const materials=path.join(course.workDir,'materials');
 await fs.mkdir(materials,{recursive:true});
 await fs.writeFile(path.join(materials,'讲义图.png'),PNG.sync.write(new PNG({width:1,height:1})));
 await indexCourseWorkspace(app.store,course.id);
 const chart=app.store.getCourse(course.id).materials.find(file=>file.name==='讲义图.png');
 await app.store.addMessage(teacher.id,{id:'course-chart',role:'assistant',text:'![讲义图](materials/讲义图.png) [打开图](./materials/讲义图.png)'});
 const historicalCalculations=[{mode:'batch',scope:{},results:[{name:'profit_march',expression:'12000-5000',result:7000}]}];
 const source='先**考虑「边界」**再用 `a ** b`。符号 \\$x\\$ 保留，实际公式 $x_i^2$ 与 8^{1/3}。';
 await app.store.addMessage(teacher.id,{id:'persisted-question',role:'user',text:'这几个颜色串的权重一样吗？',source:{kind:'showcase-student',trial:true}});
 await app.store.addMessage(teacher.id,{id:'persisted-markup',role:'assistant',text:source,source:{kind:'model-trial',model:'deepseek-flash'},modelSelection:{model:'deepseek-flash',effort:'high'},calculations:historicalCalculations});
 await app.store.addMessage(teacher.id,{id:'persisted-example',role:'assistant',text:'再看右边的权重表。',source:{kind:'showcase-lesson'}});
 const board=app.store.getBoard(teacher.id);
 board.pages[0].blocks.push({id:'color-weights',type:'markdown',markdown:'**四种情况的权重不是 $1:1:1:1$**\n\n划掉 BB 后，权重也不是 $1:1:1$。价格 $5 与 $10 照常显示。'});
 board.pages[0].blocks.push({id:'fraction-rules',type:'markdown',markdown:String.raw`行内分式 $\frac{123456}{654321}$。

$$\frac{\frac{123456}{654321}}{\frac{789012}{210987}}$$

组合数 $\binom{6}{2}$。`});
 await app.store.saveBoard(teacher.id,board);
 await page.goto(base);await page.locator('[data-teacher="'+teacher.id+'"]').click();
 const message=page.locator('[data-message-id="persisted-markup"]');
 for(let visit=0;visit<2;visit++){
   if(visit) await page.reload();
   assert.equal(await message.locator('strong').innerText(),'考虑「边界」');
   assert.equal(await message.locator('code').innerText(),'a ** b');
   assert.equal(await message.locator('.katex').count(),2);
   assert.doesNotMatch(await message.innerText(),/查看核算结果|profit_march/);
   assert.match(await message.innerText(),/符号 \$x\$ 保留/);
   assert.equal(await page.locator('[data-message-id="persisted-question"] .message-top > span').nth(1).innerText(),'我');
   assert.match(await message.locator('.message-model').innerText(),/^DeepSeek Flash · /);
   const postedChart=page.locator('[data-message-id="course-chart"]');
   const image=postedChart.getByRole('img',{name:'讲义图'});
   await image.evaluate(element=>element.decode());
   assert.equal(await image.getAttribute('src'),chart.url);
   assert.equal(await postedChart.getByRole('link',{name:'打开图'}).getAttribute('href'),chart.url);
   assert.doesNotMatch(await page.locator('#messages').innerText(),/试教学生|模型实测|示范对话/);
   assert.equal(await page.locator('[data-message-id="persisted-example"] .message-model').count(),0);
   const weights=page.locator('#board-surface [data-block-id="color-weights"]');
   assert.deepEqual(await weights.locator('.mindalong-math').evaluateAll(elements=>elements.map(el=>el.dataset.tex)),['1:1:1:1','1:1:1']);
   assert.ok((await inlineBaselineOffsets(weights.locator('.mindalong-math'))).every(offset=>Math.abs(offset)<0.5),'黑板上式子的基线对齐');
   assert.match(await weights.innerText(),/价格 \$5 与 \$10/);
 }
 for(let step=0;step<3;step++) await page.locator('#zoom-out').click();
 const liveRules=page.locator('#board-surface [data-block-id="fraction-rules"] .frac-line');
 assert.ok(await liveRules.first().evaluate(el=>el.getBoundingClientRect().height<0.5));
 await assertVisibleFractionRules(page,liveRules,'缩小后的课堂');
 assert.equal(app.store.getMessages(teacher.id).find(m=>m.id==='persisted-markup').text,source);
 assert.equal(app.store.getMessage(teacher.id,'persisted-question').source.kind,'showcase-student');
 assert.equal(app.store.getMessage(teacher.id,'persisted-markup').source.kind,'model-trial');
 const second=await app.store.addCourseTeacher(course.id,{name:'另一位老师'});
 const group=await app.store.createGroup(course.id,{name:'排版验收群',teacherIds:[teacher.id,second.id]});
 for(const teacherId of ['advisor',group.id]){
   await app.store.addMessage(teacherId,{id:'persisted-calculation',role:'assistant',text:'课程讲解保留公式 $12000-5000=7000$。',calculations:historicalCalculations});
   await page.goto(base+'/#chat/'+encodeURIComponent(teacherId));
   const lesson=page.locator('[data-message-id="persisted-calculation"]');
   await lesson.locator('.katex').waitFor();
   assert.doesNotMatch(await lesson.innerText(),/查看核算结果|profit_march/);
 }
 for(const [teacherId,messageId] of [[teacher.id,'persisted-markup'],['advisor','persisted-calculation'],[group.id,'persisted-calculation']]){
   const response=await page.request.get(base+'/api/teachers/'+encodeURIComponent(teacherId));
   assert.equal(response.ok(),true);
   const saved=(await response.json()).messages.find(m=>m.id===messageId);
   assert.deepEqual(saved.calculations,historicalCalculations);
 }
 result.checks.push('私教、班主任和群聊的历史回复保留正文公式与原始核算数据，聊天无核算面板');
 result.checks.push('正常私教入口打开旧回复、刷新重读，加粗、数学、代码和原文都正确');
 result.checks.push('示范与普通聊天使用同一署名，实测回复保留模型名；板书数字比例正确排版');
 await page.goto(base+'/snapshot.html');
 await page.waitForFunction(()=>typeof window.renderMindAlongSnapshot==='function');
 await page.evaluate(board=>window.renderMindAlongSnapshot({board,captureScale:0.32,viewport:{width:360,height:560}}),board);
 await assertVisibleFractionRules(page,page.locator('#snapshot-host [data-block-id="fraction-rules"] .frac-line'),'冻结板书截图');
 result.checks.push('普通课堂与冻结截图缩小后保留分数横线，组合数无横线');
 assert.deepEqual(result.errors,[]);result.passed=true;
}catch(error){result.error=error.stack;throw error;}finally{result.finishedAt=new Date().toISOString();await fs.writeFile(path.join(root,'test-results/rendering-latest.json'),JSON.stringify(result,null,2));await browser?.close();await app.close();}
console.log(JSON.stringify({passed:result.passed,checks:result.checks,fixtures:result.fixtures.length},null,2));
