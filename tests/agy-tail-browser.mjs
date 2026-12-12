import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
import {createApp} from '../server/app.mjs';

const proof=path.resolve(process.env.MENTORY_TEST_PROOF||'test-results/agy-fix-2026-12-01');
await fs.mkdir(proof,{recursive:true});
const output=await fs.mkdtemp(path.join(proof,'batch5-browser-'));
process.env.PLAYWRIGHT_BROWSERS_PATH=path.resolve('.tools/browsers');
const playwright=createRequire(import.meta.url)('../.tools/node_modules/playwright');
for(const engine of ['chromium','firefox']){
  const browser=await playwright[engine].launch();
  try{
    for(const [width,height] of [[1440,900],[780,844],[390,844]]){
      const workspace=path.join(output,engine+'-'+width);
      const app=await createApp({dataDir:workspace,speechDir:path.join(workspace,'speech'),port:0,previousPort:0,mock:true});
      const page=await browser.newPage({viewport:{width,height},hasTouch:width===390,acceptDownloads:true});
      page.setDefaultTimeout(12000);
      const errors=[];
      page.on('pageerror',error=>errors.push(error.message));
      const shot=name=>page.screenshot({path:workspace+'-'+name+'.png',animations:'disabled'});
      try{
        const base=await app.listen();
        await page.goto(base+'/#chat/advisor');
        const advisorFiles=page.locator('#advisor-files-tab');
        await advisorFiles.waitFor();
        if(width===390)await page.locator('#menu-toggle').click();
        const navigation=page.locator('.course-space-empty');
        await page.getByText('暂无在学课程',{exact:true}).waitFor();
        assert.deepEqual(await navigation.evaluate(el=>{
          const style=getComputedStyle(el);return [style.borderTopWidth,style.boxShadow];
        }),['0px','none']);
        await shot('零课程');
        if(width===390)await page.locator('#nav-dismiss').click();

        const left=(await advisorFiles.boundingBox()).x;
        await advisorFiles.click();
        const advisorReader=page.locator('#tutor-reader');
        await advisorReader.getByRole('button',{name:/AGENTS.md/}).waitFor();
        await advisorReader.getByRole('button',{name:'学习安排',exact:true}).waitFor();
        await advisorReader.getByRole('button',{name:/MEMORY.md/}).waitFor();
        assert.ok(Math.abs((await advisorFiles.boundingBox()).x-left)<=2);
        const upload=page.waitForEvent('filechooser');
        await advisorReader.getByRole('button',{name:'上传文件',exact:true}).click();
        await (await upload).setFiles({name:'右栏验收.txt',mimeType:'text/plain',buffer:Buffer.from('课程共享资料正文')});
        const row=advisorReader.getByRole('button',{name:/右栏验收.txt/});
        await row.waitFor();
        await shot('班主任右栏');
        await row.click();
        await advisorReader.getByText('课程共享资料正文',{exact:true}).waitFor();
        await page.locator('#advisor-overview-tab').click();
        await page.locator('#advisor-panel').waitFor();
        await advisorFiles.click();
        await advisorReader.getByRole('button',{name:/AGENTS.md/}).click();
        await page.locator('.lib-prose').getByRole('heading',{name:'全局学习约定'}).waitFor();
        await page.getByRole('button',{name:'关闭 AGENTS.md',exact:true}).click();

        await page.evaluate(()=>location.hash='#plan');
        await page.locator('.planner').waitFor();
        assert.equal(await page.locator('#edit-plan').count(),0);
        await page.locator('[data-plan-view=calendar]').click();
        const empty=page.locator('.cal-agenda .ui-state p');
        await empty.getByText('先写下安排，时间可以稍后补。',{exact:true}).waitFor();
        const lineLengths=await empty.evaluate(el=>{
          const lines=new Map(),text=el.firstChild,range=new Range();
          for(let i=0;i<text.length;i++){
            range.setStart(text,i);range.setEnd(text,i+1);
            const top=Math.round(range.getBoundingClientRect().top);
            lines.set(top,(lines.get(top)||0)+1);
          }
          return [...lines.values()];
        });
        assert.ok(lineLengths.at(-1)>=3);
        await shot('空安排');
        await page.evaluate(()=>location.hash='#files');
        await page.waitForURL('**/#files/advisor');
        const blank=page.getByRole('button',{name:/班主任的长期记忆.*尚未记录/});
        await blank.click();
        await page.getByText(/还没有长期记忆条目/).waitFor();
        await shot('记忆空态');
        const before=await page.request.get(base+'/api/advisor/memory/files').then(r=>r.json());
        assert.deepEqual(before.files,[]);

        // On a narrow screen the document covers the directory until the back control is used.
        const back=page.locator('.lib-reader-back');
        if(await back.isVisible())await back.click();
        await page.locator('[data-space-document=agreement]').click();
        const prose=page.locator('.lib-prose');
        await prose.getByRole('heading',{name:'全局学习约定'}).waitFor();
        assert.doesNotMatch(await prose.innerText(),/MENTORY:|AGREEMENT|<!--/);
        const centers=await page.locator('.lib-reader-page > .lib-reader-tools:not(:empty)').evaluate(el=>
          [...el.querySelectorAll('a,button')].map(node=>{
            const r=node.getBoundingClientRect();
            return {top:r.top,center:(r.top+r.bottom)/2};
          }));
        assert.ok(centers.length>=3);
        const rows=new Map();
        for(const {top,center} of centers)(rows.get(top)||rows.set(top,[]).get(top)).push(center);
        for(const line of rows.values())assert.ok(Math.max(...line)-Math.min(...line)<=1);
        await shot('约定阅读');
        await page.getByRole('button',{name:'查看源码'}).click();
        await page.getByText(/MENTORY:AGREEMENT:v2/).waitFor();

        if(width===390)await page.locator('#menu-toggle').click();
        await page.locator('#settings-button').click();
        const voiceTab=page.locator('#settings-page').getByRole('button',{name:'语音输入',exact:true});
        await voiceTab.click();
        await page.locator('[data-model-status]').filter({hasText:'未安装'}).last().waitFor();
        assert.equal(await page.locator('[data-model-status]').filter({hasText:'未安装'}).count(),2);
        if(width===390)await page.locator('header [data-section]').click();
        await page.locator('#settings-page nav [data-section=connection]').click();
        if(width===390)await page.locator('header [data-section]').click();
        await voiceTab.click();
        await page.locator('[data-model-status]').filter({hasText:'未安装'}).last().waitFor({timeout:500});
        assert.ok(await page.getByRole('button',{name:'下载并准备',exact:true}).isEnabled());
        await shot('语音冷启动');
        await page.keyboard.press('Escape');

        const {course,teacher}=await app.store.createCourse({name:'通用样式验收'});
        await app.store.addMessage(teacher.id,{role:'user',text:String.raw`请在黑板说明 $\frac{a}{b}$ 和 \(x\leq 2\)`});
        const board=app.store.getBoard(teacher.id);
        board.pages[0].blocks=[{id:'long-widget',type:'widget',title:'跨宽度交互教具',
          widget:{type:'html',html:'<body style="font:20px system-ui;margin:8px 8px 12px"><section style="height:460px">可交互内容</section><p id="last-line" style="margin:24px 0 32px">图表底部：两条读数都可完整查看</p></body>'}}];
        await app.store.saveBoard(teacher.id,board);
        await page.goto(base+'/#chat/'+encodeURIComponent(teacher.id));
        const boardTab=page.getByRole('button',{name:'学习黑板',exact:true}).first();
        await boardTab.waitFor();
        if(width===390){
          if(await page.locator('#nav-dismiss').isVisible())await page.locator('#nav-dismiss').click();
          assert.equal(await page.locator('#workspace').getAttribute('data-mobile-pane'),'chat');
          assert.equal(await page.locator('#mobile-chat').getAttribute('aria-pressed'),'true');
        }
        if(width===1440){
          await page.waitForFunction(()=>document.querySelector('#active-tutors .member-label small')?.textContent.includes('(a)/(b)'));
          assert.doesNotMatch(await page.locator('#active-tutors').innerText(),/\\frac|\\leq|\$/);
          const frameBorder=await navigation.evaluate(el=>getComputedStyle(el).borderTopColor);
          assert.notEqual(frameBorder,'rgba(0, 0, 0, 0)');
          await boardTab.click();
          await page.setViewportSize({width:390,height:844});
          await page.waitForFunction(()=>document.querySelector('#workspace').dataset.mobilePane==='chat');
          await page.setViewportSize({width,height});
        }
        await boardTab.click();
        const frame=page.frameLocator('#board-panel .widget-frame');
        const tail=frame.locator('#last-line');
        await tail.waitFor();
        await page.waitForFunction(()=>Number.parseFloat(document.querySelector('#board-panel .widget-frame')?.style.height)>525);
        const vertical=await tail.evaluate(el=>[document.documentElement.scrollHeight,document.documentElement.clientHeight,el.getBoundingClientRect().bottom]);
        assert.ok(vertical[0]<=vertical[1]+2&&vertical[2]<=vertical[1],vertical.join(', '));
        if(width===390){
          const candidates=page.locator('#board-expand:visible,#board-widget-open:visible,.expand-widget:visible');
          assert.deepEqual(await candidates.evaluateAll(nodes=>nodes.map(n=>n.id)),['board-widget-open']);
          await page.locator('#board-widget-open').click();
          await page.locator('.widget-wrap:popover-open').getByRole('button',{name:'回到黑板'}).waitFor();
          await page.keyboard.press('Escape');
        }
        await page.locator('#board-viewport').evaluate(el=>el.scrollTop=el.scrollHeight);
        if(width===780){
          const line=await tail.evaluate(el=>{
            const rect=el.getBoundingClientRect();return {top:rect.top,bottom:rect.bottom};
          });
          const fullyVisible=await page.locator('#board-panel .widget-frame').evaluate((el,line)=>{
            const frame=el.getBoundingClientRect(), view=document.querySelector('#board-viewport').getBoundingClientRect();
            const scale=frame.height/el.offsetHeight, origin=frame.top+el.clientTop*scale;
            return origin+line.top*scale>=view.top && origin+line.bottom*scale<=view.bottom;
          },line);
          assert.equal(fullyVisible,true,'滚动到板底后末行完整可见');
        }
        await shot('教具底部');
        await page.evaluate(id=>location.hash='#files/'+encodeURIComponent(id),course.id);
        await page.getByRole('button',{name:/本课长期记忆.*尚未记录/}).waitFor();
        assert.deepEqual(errors,[]);
        console.log(engine,width,browser.version(),'通过',output);
      }finally{await page.close();await app.close();}
    }
  }finally{await browser.close();}
}
