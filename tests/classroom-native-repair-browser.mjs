import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createApp} from '../server/app.mjs';
import {prepareClassroomArtifact} from '../server/classroom-artifact.mjs';
import {seedVideo} from './fixtures/classroom-portable.mjs';
import {nativeFixture} from './fixtures/classroom-native.mjs';

const proof=path.resolve(process.env.MENTORY_TEST_PROOF||'test-results/agy-fix-2026-12-01');
await fs.mkdir(proof,{recursive:true});
const output=await fs.mkdtemp(path.join(proof,'batch3-browser-'));
process.env.PLAYWRIGHT_BROWSERS_PATH=path.resolve('.tools/browsers');
const playwright=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const app=await createApp({port:0,dataDir:path.join(output,'workspace'),mock:false,keyFile:'',previousPort:0});
const engines=process.argv.slice(2);
if(!engines.length)engines.push('chromium','firefox');

async function checkToolbar(stage) {
  const details=await stage.locator('.mentory-toolbar').evaluate(toolbar=>{
    const cells=[...toolbar.querySelectorAll('button')].flatMap(button=>{
      const r=button.getBoundingClientRect();
      return r.width>0&&r.height>0&&getComputedStyle(button).visibility!=='hidden'?[{r,label:button.getAttribute('aria-label')||button.textContent}]:[];
    });
    const overlap=cells.flatMap(({r,label},i)=>cells.slice(i+1).filter(({r:b})=>
      Math.min(r.right,b.right)-Math.max(r.left,b.left)>1 &&
      Math.min(r.bottom,b.bottom)-Math.max(r.top,b.top)>1).map(item=>[label,item.label]));
    return {overlap,outside:cells.filter(({r})=>r.right>innerWidth+1||r.left<0).map(cell=>cell.label),labels:cells.map(cell=>cell.label)};
  });
  assert.deepEqual(details.overlap,[]);
  assert.deepEqual(details.outside,[]);
  assert.doesNotMatch(details.labels.join(','),/\b(?:Mute|Unmute|Playback speed|Previous scene|Play|Pause|Next scene|Auto-play)\b/);
}
try{
  const base=await app.listen();
  const {course}=await app.store.createCourse({name:'原生舞台验收'});
  for(const engine of engines){
    const browser=await playwright[engine].launch();
    try{
      for(const [width,height] of [[1440,900],[780,844],[390,844]]){
        const id=randomUUID(),scope={courseId:course.id,classroomId:id,strict:true};
        const fixture=await nativeFixture(scope);
        await seedVideo(app.store,course,await prepareClassroomArtifact(fixture.artifactFile,scope),{id});
        await fixture.cleanup();
        const page=await browser.newPage({viewport:{width,height},hasTouch:width===390});
        try{
          page.setDefaultTimeout(15000);
          await page.addInitScript(()=>{
            window.mentoryCspReports=[];
            document.addEventListener('securitypolicyviolation',event=>window.mentoryCspReports.push(event.violatedDirective));
          });
          const errors=[];
          page.on('pageerror',error=>errors.push(error.message));
          await page.route(/^https?:/,route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
          const shot=name=>page.screenshot({path:path.join(output,engine+'-'+width+'-'+name+'.png'),animations:'disabled'});
          await page.goto(base+'/#video/'+encodeURIComponent(course.id)+'/'+id);
          const iframe=page.locator('#video-classroom iframe[data-engine=openmaic-stage][data-ready=true]');
          await iframe.waitFor();
          const stage=iframe.contentFrame(),play=stage.getByRole('button',{name:'播放',exact:true});
          await play.waitFor();
          assert.equal(await page.getByRole('button',{name:'返回本课视频课堂',exact:true}).count(),1);
          assert.equal(await stage.getByTestId('classroom-exit').count(),0);
          if(width===1440){
            assert.equal(await page.locator('#workspace').getAttribute('data-video-only'),'');
            assert.equal(await page.locator('#chat-panel').isVisible(),false);
            const clipped=await stage.locator('.mentory-dock-actions').evaluate(dock=>
              [...dock.querySelectorAll('button,.mentory-dock-listener')].some(node=>{
                const r=node.getBoundingClientRect();
                return r.left<0 || r.right>innerWidth || r.top<0 || r.bottom>innerHeight;
              }));
            assert.equal(clipped,false,'课堂讨论控件应完整落在播放器内');
          }
          await checkToolbar(stage);
          const title=await stage.locator('.mentory-stage-header h1').boundingBox();
          assert.ok(title?.width>40);
          if(width===390){
            const rail=stage.locator('.mentory-page-rail');
            assert.equal(await rail.getAttribute('data-collapsed'),'true');
            await stage.locator('.mentory-toolbar-pages button').click();
            assert.equal(await rail.evaluate(node=>getComputedStyle(node).position),'absolute');
            await stage.locator('.mentory-toolbar-pages button').click();
            const dock=await stage.locator('.mentory-dock-speech').boundingBox();
            assert.ok(dock.width>=300&&dock.height>=44,JSON.stringify(dock));
          }
          await shot('播放器');
          if(width===1440){
            const rail=stage.locator('.mentory-page-rail');
            const pages=stage.locator('.mentory-toolbar-pages button');
            if(await rail.getAttribute('data-collapsed')==='true')await pages.click();
            await rail.and(stage.locator('[data-collapsed=false]')).waitFor();
            await page.setViewportSize({width:390,height:844});
            await stage.locator('#openmaic-stage[data-stage-compact]').waitFor();
            await rail.and(stage.locator('[data-collapsed=true]')).waitFor({state:'attached'});
            await checkToolbar(stage);
            await shot('宽屏切窄后目录折叠');
            await page.setViewportSize({width,height});
            await stage.locator('#openmaic-stage[data-stage-compact]').waitFor({state:'detached'});
          }
          await play.click();
          const audio=stage.locator('#mentory-narration');
          await audio.waitFor({state:'attached'});
          await stage.getByRole('button',{name:'暂停',exact:true}).waitFor();
          const interrupt=stage.getByRole('button',{name:'中途插话',exact:true});
          await interrupt.click();
          const input=stage.getByRole('textbox',{name:'课堂提问'});
          await input.waitFor();
          assert.equal(await input.evaluate(node=>document.activeElement===node),true);
          assert.equal(await audio.evaluate(node=>node.paused),true);
          await input.fill('我想先确认观察条件。');
          const failed=page.waitForResponse(response=>response.url().endsWith('/stage/discussion'));
          await input.press('Enter');
          assert.equal((await failed).status(),409);
          await stage.getByText(/请先在.*设置.*模型连接/).first().waitFor();
          assert.doesNotMatch(await stage.locator('body').innerText(),/Pi chat request failed|\bSYSTEM\b/i);
          assert.deepEqual(await stage.locator('body').evaluate(()=>window.mentoryCspReports),[]);
          assert.deepEqual(await stage.locator('.mentory-chat-drawer img').evaluateAll(nodes=>
            nodes.filter(node=>!node.complete||node.naturalWidth===0).map(node=>node.src.slice(0,40))),[]);
          await shot('插话与中文提示');

          if(width===1440){
            await stage.getByRole('button',{name:'打开互动白板',exact:true}).click();
            await stage.getByRole('button',{name:'收起互动白板',exact:true}).waitFor();
            await stage.getByRole('button',{name:'下一场景',exact:true}).click();
            await stage.getByRole('button',{name:'开始答题',exact:true}).click();
            await stage.getByText('输入为三时，读数是多少？').first().waitFor();
            await stage.getByRole('button',{name:'打开互动白板',exact:true}).waitFor();
            await shot('测验白板收起');
            await stage.getByRole('button',{name:'上一场景',exact:true}).click();
            await stage.getByRole('switch',{name:'编辑'}).click();
            const code=stage.getByRole('button',{name:'编辑代码块',exact:true});
            await code.waitFor();
            await code.dblclick();
            const editor=stage.getByRole('dialog',{name:'编辑代码块',exact:true});
            await editor.getByLabel('代码',{exact:true}).fill('print(3 * reading)');
            await editor.getByRole('button',{name:'应用代码'}).click();
            await stage.getByText('print(3 * reading)',{exact:true}).first().waitFor();
            assert.doesNotMatch(await stage.locator('body').innerText(),/not implemented/);
            await shot('代码编辑');
            const saved=page.waitForResponse(response=>response.url().endsWith('/edit')&&response.request().method()==='POST');
            await stage.getByRole('button',{name:'保存新版本',exact:true}).click();
            assert.ok((await saved).ok());
            assert.equal(app.store.videoClassrooms.detail(course.id,id).classroom.version,2);
          }
          assert.deepEqual(errors,[]);
        }catch(error){
          await page.screenshot({path:path.join(output,engine+'-'+width+'-验收现场.png')});
          const frame=page.frameLocator('#video-classroom iframe');
          console.log((await frame.locator('body').innerText({timeout:1500}).catch(()=>''))?.slice(-1000));
          throw error;
        }finally{await page.close();}
      }
      console.log(engine,browser.version(),output);
    }finally{await browser.close();}
  }
}finally{await app.close();}
