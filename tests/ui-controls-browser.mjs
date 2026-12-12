import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {createApp} from '../server/app.mjs';
import {prepareClassroomArtifact,prepareClassroomManifest} from '../server/classroom-artifact.mjs';
import {seedVideo} from './fixtures/classroom-portable.mjs';
import {productClassroom} from './fixtures/classroom-product.mjs';
import {legacyWelcome} from './fixtures/legacy-advisor-welcome.mjs';
import {openCourseTeacher} from './fixtures/course-space.mjs';

process.env.PLAYWRIGHT_BROWSERS_PATH=path.resolve('.tools/browsers');
const {chromium}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const parent=path.resolve('test-results');
await mkdir(parent,{recursive:true});
const directory=await mkdtemp(path.join(parent,'ui-system-'));
const app=await createApp({port:0,dataDir:path.join(directory,'data'),mock:true});
const errors=[], checks=[], screenshots=[], pages=[];
let browser;

async function inspect(page,{width,hasTouch},state,{dialog=false}={}) {
  const metrics=await page.evaluate(dialog=>{
    const viewport={width:innerWidth,height:innerHeight,scroll:document.documentElement.scrollWidth};
    const root=dialog?document.querySelector('#modal'):document.body;
    const shown=node=>{
      if(node.closest('[hidden],[inert],[aria-hidden=true]'))return false;
      const closed=node.closest('details:not([open])');
      if(closed && !closed.querySelector(':scope > summary')?.contains(node))return false;
      const style=getComputedStyle(node);
      if(style.display==='none'||style.visibility==='hidden'||style.opacity==='0')return false;
      const box=node.getBoundingClientRect();
      return box.width>0 && box.height>0;
    };
    const label=node=>(node.getAttribute('aria-label')||node.textContent.trim()||node.localName).slice(0,60);
    const groups=[...root.querySelectorAll('[data-control-region]')].map(region=>({
      id:region.dataset.controlRegion,
      primary:[...region.querySelectorAll('.ui-control--primary')].filter(shown).map(label),
    }));
    const loose=[...root.querySelectorAll('.ui-control--primary')].filter(node=>shown(node)&&!node.closest('[data-control-region]')).map(label);
    const roles='.ui-control,.ui-input,.ui-textarea,.ui-select,.ui-tab,.ui-row,.ui-menu > summary,.ui-menu-item,.ui-icon';
    const controls=[...root.querySelectorAll(roles)].filter(shown).map(node=>{
      const style=getComputedStyle(node);
      return {label:label(node),height:node.getBoundingClientRect().height,minHeight:parseFloat(style.minHeight),
        font:parseFloat(style.fontSize),radii:['borderTopLeftRadius','borderTopRightRadius','borderBottomRightRadius','borderBottomLeftRadius'].map(key=>style[key])};
    });
    const tiny=[];
    const text=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
    for(let node=text.nextNode();node;node=text.nextNode()){
      if(!node.nodeValue.trim())continue;
      const element=node.parentElement;
      if(element.closest('svg,script,style,option,[hidden],[inert],[aria-hidden=true]'))continue;
      const closed=element.closest('details:not([open])');
      if(closed && !closed.querySelector(':scope > summary')?.contains(element))continue;
      const style=getComputedStyle(element);
      if(parseFloat(style.fontSize)>=12 || style.visibility!=='visible')continue;
      if([...ancestors(element)].some(parent=>{
        const computed=getComputedStyle(parent);
        return computed.opacity==='0' || (parent.clientWidth<=1 && computed.clipPath!=='none');
      }))continue;
      const range=new Range();
      range.selectNodeContents(node);
      if([...range.getClientRects()].some(rect=>rect.width>1 && rect.height>1 && rect.right>0 &&
        rect.bottom>0 && rect.left<viewport.width && rect.top<viewport.height))
        tiny.push({text:node.nodeValue.trim().slice(0,60),style:style.fontSize,element:element.className});
    }
    function* ancestors(node){for(;node;node=node.parentElement)yield node;}
    return {viewport,groups,loose,controls,tiny,coarse:matchMedia('(pointer: coarse)').matches,
      current:[...document.querySelectorAll('[aria-current="page"]')].map(node=>node.closest('#sidebar')?.id ?? null)};
  },dialog);
  const prefix=width+' '+state;
  assert.equal(metrics.viewport.width,width,prefix+' 视口宽度');
  assert.ok(metrics.viewport.scroll<=width,prefix+' 横向溢出 '+JSON.stringify(metrics.viewport));
  assert.equal(metrics.coarse,Boolean(hasTouch),prefix+' 指针类型');
  assert.deepEqual(metrics.current,['sidebar'],prefix+' 唯一的页面当前位置');
  assert.deepEqual(metrics.groups.filter(group=>group.primary.length>1),[],prefix+' 区域主动作冲突');
  assert.deepEqual(metrics.loose,[],prefix+' 未标记区域的主动作');
  assert.deepEqual(metrics.tiny,[],prefix+' 小于 12px 的可见文本');
  const debug=state==='video-empty'&&!metrics.controls.length ? await page.evaluate(()=>({body:document.body.innerHTML.slice(-1800),controls:[...document.querySelectorAll('.ui-control')].map(n=>({text:n.textContent.trim(),rect:n.getBoundingClientRect().toJSON(),hidden:n.closest('[hidden]')?.id||null,details:n.closest('details:not([open])')?.className||null,display:getComputedStyle(n).display,vis:getComputedStyle(n).visibility}))})) : null;
  assert.ok(metrics.controls.length>0,prefix+' 缺少可测控件 '+JSON.stringify(debug));
  const minimum=hasTouch?44:36;
  const invalid=metrics.controls.filter(control=>control.height<minimum-0.5 || control.minHeight<minimum || control.font<12 ||
    control.radii.some(radius=>!['4px','8px','12px','50%'].includes(radius)));
  assert.deepEqual(invalid,[],prefix+' 控件触达尺寸、圆角和字号');
  checks.push({state,width,controls:metrics.controls.length,regions:metrics.groups.length});
}

async function inViewport(control) {
  return control.evaluate(node=>{
    const rect=node.getBoundingClientRect(), viewport=visualViewport;
    const hit=document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2);
    return rect.top>=0 && rect.left>=0 && rect.bottom<=viewport.height && rect.right<=viewport.width && node.contains(hit);
  });
}

async function screenshot(page,name,width) {
  const file=path.join(directory,name+'-'+width+'.png');
  await page.screenshot({path:file,animations:'disabled'});
  screenshots.push(file);
}

async function assertStarter(page,teacherId,text) {
  await page.waitForFunction(({teacherId,text})=>{
    const input=document.querySelector('#message-input');
    const current=document.querySelector('#sidebar [aria-current=page]');
    return current?.dataset.teacher===teacherId && input===document.activeElement && input.value===text;
  },{teacherId,text});
}

try {
  const base=await app.listen();
  const videoUrl=hash=>base+'/'+hash;
  const {store}=app;
  const {course}=await store.createCourse({name:'交互验收课'});
  const {course:second}=await store.createCourse({name:'第二门验收课'});
  await store.addCourseTeacher(course.id,{name:'练习老师',description:'一起订正原答'});
  browser=await chromium.launch();
  for(const options of [
    {viewport:{width:1440,height:1000}},
    {viewport:{width:780,height:437}},
    {viewport:{width:390,height:844},isMobile:true,hasTouch:true},
  ]){
    const {width}=options.viewport, screen={width,hasTouch:options.hasTouch};
    const page=await browser.newPage(options);
    pages.push({page,screen});
    page.on('pageerror',error=>errors.push(error.message));
    await page.route(/^https?:/,route=>new URL(route.request().url()).origin===base?route.continue():route.abort());

    await page.goto(base+'/#course/'+course.id);
    await page.locator('.course-home h1').getByText(course.name,{exact:true}).waitFor();
    assert.equal(await page.locator('.course-home-links').count(),0);
    assert.equal(await page.locator('.course-home a[href^="#course/"]').count(),0);
    assert.equal(await page.getByText('开始一节课',{exact:true}).count(),0);
    assert.equal(await page.locator('.course-home [data-course-teacher]').count(),2);
    assert.ok(await page.getByText('一起订正原答',{exact:true}).isVisible());
    const geometry=await page.locator('.course-home-actions .ui-control--secondary').evaluateAll(nodes=>nodes.map(node=>{
      const style=getComputedStyle(node);
      return {tag:node.tagName,appearance:[style.height,style.paddingInline,style.borderRadius,style.borderColor,
        style.backgroundColor,style.fontSize,style.fontWeight]};
    }));
    assert.deepEqual(geometry.map(item=>item.tag),['A','BUTTON']);
    assert.deepEqual(geometry[0].appearance,geometry[1].appearance);
    assert.equal(geometry[0].appearance[0],options.hasTouch?'44px':'36px');
    await inspect(page,screen,'course-empty');
    await screenshot(page,'course-empty',width);
    const privateChat=()=>page.locator('[data-course-teacher="'+course.teacherId+'"]');
    await privateChat().click();
    await page.locator('#message-input:enabled').fill('我的原有私聊草稿');
    await page.goto(base+'/#course/'+course.id);
    await privateChat().click();
    await page.waitForFunction(text=>document.querySelector('#message-input')?.value===text,'我的原有私聊草稿');
    if(options.hasTouch)await page.locator('#menu-toggle').click();
    await page.locator('#add-course').click();
    const dialog=page.getByRole('dialog',{name:'添加课程'});
    const recommended=dialog.getByRole('button',{name:'和班主任一起创建',exact:true});
    assert.ok(await recommended.getByText('推荐',{exact:true}).isVisible());
    await dialog.getByRole('button',{name:'手动创建课程',exact:true}).click();
    await page.getByLabel('课程名称').waitFor();
    await page.getByRole('button',{name:'返回创建方式'}).click();
    await inspect(page,screen,'add-course-options',{dialog:true});
    await screenshot(page,'add-course-options',width);
    await recommended.click();
    await assertStarter(page,'advisor','我想创建一门新课程：');
    for(const id of ['advisor',course.teacherId])
      assert.equal(store.getMessages(id).some(message=>message.role==='user'),false,'入口只存草稿');

    if(options.hasTouch)await page.locator('#menu-toggle').click();
    const another=page.locator('[data-space="'+second.id+'"]');
    if(await another.getAttribute('aria-expanded')==='false')await another.click();
    await page.locator('[data-course-home="'+second.id+'"]').click();
    await page.locator('.course-home h1').getByText(second.name,{exact:true}).waitFor();
    assert.equal(await page.locator('#sidebar [aria-current=page]').getAttribute('data-course-home'),second.id);

    await page.goto(base+'/#plan');
    const add=page.getByRole('button',{name:'添加安排',exact:true});
    await add.waitFor();
    assert.ok(await inViewport(add),'添加安排在首屏内');
    assert.equal(await page.locator('.ui-state [data-add-task].ui-control--primary').count(),1);
    await inspect(page,screen,'plan-empty');
    await screenshot(page,'plan-empty',width);
    await add.click();
    const input=page.getByRole('textbox',{name:'新安排'});
    await input.waitFor();
    assert.ok(await input.evaluate(node=>node===document.activeElement));
    await page.getByRole('button',{name:'取消',exact:true}).click();
    await page.getByRole('button',{name:'日历',exact:true}).click();
    await page.locator('.cal-jump summary').click();
    await inspect(page,screen,'calendar-empty');
    await page.locator('.cal-jump summary').click();
    await page.locator('.cal-agenda .ui-state [data-add-task]').click();
    const save=page.getByRole('button',{name:'保存安排',exact:true});
    await save.waitFor();
    assert.ok(await inViewport(save),'保存安排可直接触达');
    await inspect(page,screen,'plan-dialog',{dialog:true});
    await screenshot(page,'plan-dialog',width);
    if(options.hasTouch){
      await page.setViewportSize({width,height:430});
      const dialog=page.locator('#modal');
      assert.ok(await dialog.evaluate(node=>node.scrollHeight>node.clientHeight),'小视口中的真实安排表单需要滚动');
      assert.ok(await inViewport(save),'安排表单发生纵向滚动时，保存按钮仍可直接触达');
      await page.setViewportSize(options.viewport);
    }
    await page.locator('#task-form').getByRole('button',{name:'取消',exact:true}).click();
    await page.locator('#modal').waitFor({state:'hidden'});

    await page.goto(base+'/#files/'+course.id);
    const library=page.locator('.library');
    const scope=library.getByRole('navigation',{name:'资料位置'});
    await scope.waitFor();
    assert.deepEqual((await scope.getByRole('button').allTextContents()).map(text=>text.trim()),['班主任空间',course.name,second.name]);
    assert.equal(await scope.locator('select').count(),0);
    assert.equal(await scope.getByRole('button',{name:course.name,exact:true}).getAttribute('aria-pressed'),'true');
    const upload=library.getByRole('button',{name:'上传文件',exact:true});
    await upload.waitFor();
    assert.equal(await library.locator('[data-library-empty] .ui-control--primary').count(),1);
    await inspect(page,screen,'library-empty');
    await screenshot(page,'library-empty',width);
    const chooser=page.waitForEvent('filechooser');
    await upload.click();
    assert.ok((await chooser).isMultiple());
    const search=library.getByRole('searchbox',{name:'搜索课程资料'});
    await search.fill('没有这份文件');
    const clear=library.getByRole('button',{name:'清空搜索',exact:true});
    await clear.waitFor();
    await inspect(page,screen,'library-no-results');
    await screenshot(page,'library-no-results',width);
    await clear.click();
    await library.locator('[data-library-empty]').waitFor();
    assert.equal(await search.inputValue(),'');
    assert.ok(await search.evaluate(node=>node===document.activeElement));
    const secondTab=scope.getByRole('button',{name:second.name,exact:true});
    await secondTab.click();
    await library.getByRole('heading',{name:second.name,exact:true}).waitFor();
    assert.ok(await secondTab.evaluate(node=>node===document.activeElement));
    assert.equal(await secondTab.getAttribute('aria-pressed'),'true');
    assert.equal(new URL(page.url()).hash,'#files/'+encodeURIComponent(second.id));
  }

  const desktop=pages[0].page;
  async function importVideo(course,title) {
    const id=randomUUID();
    const scope={courseId:course.id,classroomId:id,strict:true};
    const source=await productClassroom(scope);
    try{
      const prepared=await prepareClassroomArtifact(source.artifactFile,scope);
      if(title){
        const renamed=await prepareClassroomManifest({...prepared.manifest,title,stage:{...prepared.manifest.stage,name:title}},scope,
          (_asset,name)=>prepared.files.get(name));
        return {id,title,artifact:await seedVideo(store,course,renamed,{id})};
      }
      const artifact=await seedVideo(store,course,prepared,{id});
      return {id,title:artifact.title,artifact};
    }finally{await source.cleanup();}
  }
  const room=await importVideo(course);
  const chatLink=base+'/#chat/'+encodeURIComponent(course.teacherId);
  for(const {page,screen} of pages){
    await page.goto(base+'/#course/'+course.id);
    const row=page.locator('.course-home .course-video-card [data-video-poster]');
    await row.waitFor();
    assert.match(await row.getAttribute('aria-label'),/^视频课堂：/);
    assert.match(await row.locator('.video-poster-foot').textContent(),/^4 个场景/);
    await row.scrollIntoViewIfNeeded();
    await screenshot(page,'course-video-row',screen.width);
    await page.goto(videoUrl('#video/'+encodeURIComponent(course.id)+'/'+room.id));
    await page.locator('#video-classroom iframe[data-ready=true]').waitFor();
    assert.equal(await page.locator('#video-classroom.video-empty-surface').count(),0);
    await page.locator('#workspace[data-video-only]').waitFor();
    await page.getByRole('button',{name:'返回老师',exact:true}).waitFor();
    if(screen.hasTouch)assert.equal(await page.locator('#mobile-jump').isVisible(),false);
    assert.equal(await page.getByRole('button',{name:'分栏查看私教',exact:true}).count(),0);
    const stage=page.frameLocator('#video-classroom iframe[data-ready=true]');
    assert.equal(await page.locator('.video-export-menu summary').isVisible(),false);
    await stage.getByRole('button',{name:'导出 PPTX',exact:true}).click();
    for(const name of ['导出 PPTX','导出课堂 ZIP','导出为 HTML'])
      await stage.getByRole('menuitem',{name:new RegExp('^'+name)}).waitFor();
    await inspect(page,screen,'video-menu');
  }
  const openNames=Array.from({length:6},(_,index)=>'资料 '+(index+1)+' '+('很长的课堂文件名称'.repeat(5))+'.txt');
  const files=await Promise.all(openNames.map(async name=>{
    const response=await desktop.request.post(base+'/api/upload',{data:{courseId:course.id,name,mime:'text/plain',
      data:Buffer.from(name+'\n这份文件用于检验课时的阅读位置。').toString('base64')}});
    assert.ok(response.ok(),await response.text());
    return response.json();
  }));
  for(const {page,screen} of pages){
    await page.goto(chatLink);
    if(screen.hasTouch)await page.locator('[data-reader-close]').click();
    const reader=page.locator('#open-reader');
    const assertMode=async id=>assert.deepEqual(await page.locator('.reader-tabs [aria-pressed=true]:not(#mobile-chat)').evaluateAll(nodes=>nodes.map(node=>node.id)),[id]);
    for(const file of files){
      await reader.click();
      if(await page.locator("[data-reader-directory]").isVisible())await page.locator("[data-reader-directory]").click();
      await page.locator('[data-reader-open="'+file.id+'"]').click();
      await page.locator('[data-reader-sheet] pre').waitFor();
      await assertMode('open-reader');
    }
    const last=files.at(-1),note=page.locator('[data-reader-note]');
    await page.locator('[data-reader-drawer]').click();
    await note.fill('原文件中的未发送批注');
    const tab=page.locator('[role=tab][aria-selected=true]');
    assert.equal(await tab.textContent(),last.name);
    assert.equal(await tab.getAttribute('title'),last.name);
    const tablist=page.getByRole('tablist',{name:'打开的课堂文件'});
    assert.equal(await tablist.getByRole('tab').count(),files.length);
    const modes=page.locator('#course-modes button:not([hidden]):not(#mobile-chat)');
    assert.equal(await modes.count(),3);
    for(const mode of await modes.all())assert.ok(await inViewport(mode));
    assert.ok((await tablist.boundingBox()).y>(await modes.first().boundingBox()).y);
    await screenshot(page,'six-file-tabs',screen.width);
    assert.equal(await page.locator('[data-reader-tab]').count(),files.length);
    assert.ok(await page.locator('#tutor-reader .reader-file-tabs').evaluate(el=>el.scrollWidth>el.clientWidth));
    await page.locator('#open-course-video').click();
    await page.locator('#course-video-library .course-video-card').first().click();
    await page.locator('#video-classroom iframe').waitFor();
    await assertMode('open-course-video');
    await reader.click();
    await page.waitForFunction(()=>document.querySelector('[data-reader-note]')?.value==='原文件中的未发送批注');
    await assertMode('open-reader');
    await page.locator('[data-reader-close]').click();
    await page.locator('#board-viewport:visible').waitFor();
    await assertMode('');
    await reader.click();
    await page.locator('[data-reader-tab="'+last.id+'"]').waitFor();
    await page.waitForFunction(()=>document.querySelector('[data-reader-note]')?.value==='原文件中的未发送批注');
    await assertMode('open-reader');
    assert.equal(await tab.textContent(),last.name);
    assert.equal(await page.locator('#board-saved').isVisible(),false);
    await screenshot(page,'reader-restored',screen.width);
  }
  const longVideo=await importVideo(course,'练习回放 '+('LongFixtureTitle'.repeat(5)));
  const foreignTitle='另一门课的视频 fixture';
  const foreignRoom=await importVideo(second,foreignTitle);
  const {course:emptyCourse}=await store.createCourse({name:'尚未制作视频的课程 fixture'});
  async function openTeacherChat(page,screen,target,teacherId=target.teacherId) {
    const menu=page.locator('#menu-toggle');
    if(await menu.getAttribute('aria-expanded')==='false')await menu.click();
    await openCourseTeacher(page,target,teacherId);
    await page.waitForURL(url=>url.hash==='#chat/'+encodeURIComponent(teacherId));
    await page.locator('#workspace:not([inert]) #message-input:enabled').waitFor({state:'attached'});
    if(screen.hasTouch)await page.locator('[data-reader-close]').click();
  }
  const galleryOf=page=>page.locator('#board-panel.course-video-gallery #course-video-library');
  const assertVideoSelected=async page=>assert.deepEqual(await page.locator('.reader-tabs [aria-pressed=true]:not(#mobile-chat)')
    .evaluateAll(nodes=>nodes.map(node=>node.id)),['open-course-video']);
  for(const {page,screen} of pages){
    await page.goto(videoUrl(''));
    await openTeacherChat(page,screen,course);
    const gallery=galleryOf(page);
    const reader=page.locator('#open-reader');
    for(const file of files){
      await reader.click();
      if(await page.locator("[data-reader-directory]").isVisible())await page.locator("[data-reader-directory]").click();
      await page.locator('[data-reader-open="'+file.id+'"]').click();
      await page.locator('[data-reader-sheet] pre').waitFor();
    }
    const note=page.locator('[data-reader-note]');
    await page.locator('[data-reader-drawer]').click();
    await note.fill('课程对话中的未发送批注');
    const revision=store.getBoard(course.teacherId).version;
    const reads=[];
    const track=request=>{
      if(new URL(request.url()).pathname.startsWith('/api/'))reads.push(request.method());
    };
    page.on('request',track);
    await page.locator('#open-course-video').click();
    await gallery.getByText('2 段视频课堂',{exact:true}).waitFor();
    page.off('request',track);
    assert.equal(await page.locator('dialog[open]').count(),0);
    assert.equal(new URL(page.url()).hash,'#course/'+encodeURIComponent(course.id)+'/videos');
    assert.equal(store.getBoard(course.teacherId).version,revision);
    assert.ok(reads.length>0 && reads.every(method=>method==='GET'),JSON.stringify(reads));
    assert.equal(await gallery.getByRole('heading',{name:course.name,exact:true}).count(),1);
    assert.equal(await gallery.getByText(foreignTitle,{exact:true}).count(),0);
    await assertVideoSelected(page);
    for(const selector of ['.board-pagebar','#board-viewport','.board-toolbar','#video-classroom','#tutor-reader'])
      assert.equal(await page.locator(selector).isVisible(),false,selector);
    assert.ok(await page.locator('#board-viewport').evaluate(node=>node.clientWidth>0&&node.clientHeight>0));
    const cards=gallery.locator('.course-video-card');
    assert.equal(await cards.count(),2);
    const geometry=await gallery.evaluate(node=>{
      const cards=[...node.querySelectorAll('.course-video-card')].map(card=>{
        const poster=card.querySelector('[data-video-poster]').getBoundingClientRect();
        return {top:card.offsetTop,height:card.offsetHeight,overflow:card.scrollWidth>card.clientWidth+1,
          aspect:poster.width/poster.height};
      });
      return {cards,available:node.clientWidth,overflow:node.scrollWidth>node.clientWidth+1||document.documentElement.scrollWidth>innerWidth};
    });
    assert.equal(geometry.overflow,false,JSON.stringify(geometry));
    assert.ok(geometry.cards.every(card=>card.height>=44&&!card.overflow&&Math.abs(card.aspect-16/9)<.02));
    assert.equal(geometry.cards[0].top===geometry.cards[1].top,geometry.available>520);
    await inspect(page,screen,'course-video-gallery');
    await screenshot(page,'course-video-gallery',screen.width);
    await reader.click();
    await page.waitForFunction(()=>document.querySelector('[data-reader-note]')?.value==='课程对话中的未发送批注');
    assert.equal(await page.locator('[data-reader-tab]').count(),files.length);
    assert.ok(await page.locator('#tutor-reader .reader-file-tabs').evaluate(el=>el.scrollWidth>el.clientWidth));
    await page.locator('[data-reader-tab="'+files.at(-1).id+'"]').click();
    await page.waitForFunction(()=>document.querySelector('[data-reader-note]')?.value==='课程对话中的未发送批注');
    assert.equal(await gallery.count(),0);
    await page.locator('#open-course-video').click();
    await gallery.getByText('2 段视频课堂',{exact:true}).waitFor();
    const target=longVideo;
    const card=cards.and(page.locator('a[href$="/'+target.id+'"]'));
    assert.equal(await card.locator(':scope > strong').textContent(),target.title);
    assert.equal(new URL(await card.getAttribute('href'),base).hash,'#video/'+encodeURIComponent(course.id)+'/'+target.id);
    const iframe=page.locator('#video-classroom iframe');
    const wav=page===desktop?page.waitForResponse(response=>response.url().includes('.wav')&&[200,206].includes(response.status())):null;
    // Preserve the earlier assertion if teardown closes this pending waiter.
    wav?.catch(()=>{});
    const releaseManifest=Promise.withResolvers();
    if(page===desktop)await page.route(url=>url.pathname.endsWith('/videos/'+target.id+'/classroom') &&
      url.searchParams.get('artifactId')===target.artifact.artifactId,async route=>{
      await releaseManifest.promise;await route.continue();
    },{times:1});
    try{
      await card.click();
      if(page===desktop){
        const labels=page.locator('#video-classroom [data-player-state=loading][data-phase=manifest] .video-state-steps small');
        await labels.first().waitFor();
        const sizes=await labels.evaluateAll(nodes=>nodes.map(node=>parseFloat(getComputedStyle(node).fontSize)));
        assert.equal(sizes.length,4);
        assert.ok(sizes.every(size=>size>=12),'课堂加载时的进度标签须至少为 12px，实测：'+sizes.join(', '));
        checks.push({state:'video-player-loading-fonts',width:screen.width,sizes});
      }
    }finally{releaseManifest.resolve();}
    await iframe.waitFor();
    assert.ok((await iframe.getAttribute('src')).includes(target.artifact.artifactId));
    await assertVideoSelected(page);
    assert.equal(await gallery.count(),0);
    const player=page.frameLocator('#video-classroom iframe');
    await player.getByText(/第一组数/).first().waitFor();
    if(wav){
      await player.getByRole('button',{name:'播放',exact:true}).click();
      assert.match((await wav).headers()['content-type'],/^audio\/wav/);
      await player.locator('#mentory-narration').evaluate(audio=>new Promise((resolve,reject)=>{
        const deadline=performance.now()+6000;
        function check(){
          if(!audio.paused&&audio.currentTime>0)resolve();
          else if(performance.now()>deadline)reject(new Error('Fixture WAV 未开始播放'));
          else requestAnimationFrame(check);
        }
        check();
      }));
      await player.getByRole('button',{name:'暂停',exact:true}).click();
      checks.push({state:'course-video-player-audio',width:screen.width,classroomId:target.id});
      await screenshot(page,'course-video-player',screen.width);
      await player.getByRole('button',{name:'导出 PPTX',exact:true}).click();
      assert.equal(await page.getByRole('button',{name:'所有视频课堂',exact:true}).count(),0);
      await page.keyboard.press('Escape');
    }

    await page.getByRole('button',{name:'返回本课视频课堂',exact:true}).click();
    await gallery.waitFor();
    await openTeacherChat(page,screen,emptyCourse);
    if(page===desktop){
      await page.route('**/api/video-classrooms?*',route=>route.fulfill({status:503,json:{error:'Fixture unavailable'}}),{times:1});
      await page.locator('#open-course-video').click();
      await gallery.getByRole('alert').waitFor();
      assert.equal(await page.locator('dialog[open]').count(),0);
      await screenshot(page,'course-video-retry',screen.width);
      await gallery.getByRole('button',{name:'重新加载',exact:true}).click();
    }else await page.locator('#open-course-video').click();
    await gallery.getByRole('heading',{name:'这门课还没有视频课堂',exact:true}).waitFor();
    assert.equal(await gallery.getByText('0 段视频课堂',{exact:true}).count(),1);
    const ask=gallery.getByRole('button',{name:'去和课程老师聊一聊',exact:true});
    assert.ok(await inViewport(ask));
    await inspect(page,screen,'course-video-empty');
    await screenshot(page,'course-video-empty',screen.width);
    await ask.click();
    await page.waitForFunction(()=>document.activeElement?.id==='message-input');
    assert.equal(await gallery.count(),0);
    assert.equal(await page.locator('dialog[open]').count(),0);
    assert.equal(new URL(page.url()).hash,'#chat/'+encodeURIComponent(emptyCourse.teacherId));
    if(screen.hasTouch)await page.locator('[data-reader-close]').click();
    await page.locator('#open-course-video').click();
    await gallery.waitFor();
    await page.locator('[data-reader-close]').click();
    await page.locator('#board-viewport').waitFor();
    assert.equal(await gallery.count(),0);
  }
  // Deliver a response even if the caller aborts, to exercise both guards.
  await desktop.evaluate(()=>{
    const original=window.fetch;
    window.fetch=(url,options)=>{
      if(!String(url).startsWith('/api/video-classrooms?'))return original(url,options);
      window.fetch=original;
      options.signal.addEventListener('abort',()=>window.cancelledGallery=true,{once:true});
      return original(url,{...options,signal:undefined});
    };
  });
  const {promise:releaseRead,resolve:finishRead}=Promise.withResolvers();
  await desktop.route('**/api/video-classrooms?*',async route=>{
    await releaseRead;
    await route.continue();
  },{times:1});
  await desktop.locator('#open-course-video').click();
  await galleryOf(desktop).getByRole('status').waitFor();
  await desktop.locator('[data-reader-close]').click();
  const lateResponse=desktop.waitForResponse(base+'/api/video-classrooms?'+new URLSearchParams({courseId:emptyCourse.id}));
  finishRead();
  await (await lateResponse).finished();
  assert.equal(await desktop.evaluate(()=>window.cancelledGallery),true);
  await desktop.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(await galleryOf(desktop).count(),0);
  assert.equal(await desktop.locator('#open-course-video').getAttribute('aria-pressed'),'false');
  await store.setCourseArchived(second.id,true);
  const globalVideos=await (await desktop.request.get(base+'/api/video-classrooms')).json();
  assert.equal(globalVideos.classrooms.some(item=>item.courseId===second.id),false);
  await desktop.goto(videoUrl('#chat/'+encodeURIComponent(second.teacherId)));
  await desktop.reload();
  await desktop.locator('#header-title .archived-caption').waitFor();
  await desktop.locator('#workspace:not([inert]) #message-input:disabled').waitFor({state:'attached'});
  await desktop.locator('#open-course-video').click();
  const archivedCard=galleryOf(desktop).locator('.course-video-card').filter({hasText:foreignTitle});
  await archivedCard.waitFor();
  assert.equal(await galleryOf(desktop).locator('.course-video-card').count(),1);
  await archivedCard.click();
  const archivedPlayer=desktop.frameLocator('#video-classroom iframe');
  await archivedPlayer.getByRole('button',{name:'播放',exact:true}).waitFor();
  assert.ok((await desktop.locator('#video-classroom iframe').getAttribute('src')).includes(foreignRoom.artifact.artifactId));
  await assertVideoSelected(desktop);
  await store.setCourseArchived(second.id,false);
  const runId=randomUUID();
  await store.saveRun({id:runId,teacherId:course.teacherId,status:'complete',startedAt:'2026-01-01T10:00:00Z',
    finishedAt:'2026-01-01T10:00:12Z',evidence:[
      {type:'tool',callId:'read',name:'read_course_material',status:'started'},
      {type:'tool',callId:'read',name:'read_course_material',status:'completed'},
      {type:'tool',callId:'write',name:'board_write',status:'completed'},
    ]});
  await store.addMessage(course.teacherId,{id:'activity-reply',role:'assistant',text:'来看这一页。',runId});
  await store.addMessage(course.teacherId,{id:'plain-reply',role:'assistant',text:'直接回答。'});
  for(const {page,screen} of pages){
    await page.goto(base+'/#chat/'+course.teacherId);
    if(page===desktop)await page.reload();
    const reply=page.locator('[data-message-id=activity-reply]');
    const activity=reply.locator('details.message-activity');
    await activity.waitFor();
    assert.equal(await activity.evaluate(node=>node.open),false);
    assert.equal(await activity.evaluate(node=>node.nextElementSibling.className),'message-content');
    await activity.locator('summary').press('Enter');
    assert.ok(await activity.getByText('查阅课程资料',{exact:true}).isVisible());
    assert.ok(await activity.getByText('写入板书',{exact:true}).isVisible());
    assert.ok(await activity.getByText('工作步骤 · 12 秒',{exact:true}).isVisible());
    assert.equal(await page.locator('[data-message-id=plain-reply] .message-activity').count(),0);
    await screenshot(page,'message-activity',screen.width);
    assert.equal(await reply.getByRole('button',{name:'消息操作'}).count(),1);
  }
  for(let index=0;index<9;index++)await store.createCourse({name:'课架验收专题 '+index});
  const short=pages.find(({screen})=>screen.width===780).page;
  await short.reload();
  const rail=short.locator('#active-tutors');
  await rail.locator('.space-toggle').nth(8).waitFor();
  const well=await rail.evaluate(element=>{
    const rows=[...element.querySelectorAll('.space-toggle')].slice(0,2);
    const surface=getComputedStyle(element);
    return {visible:element.clientHeight,rows:rows.reduce((height,row)=>height+row.getBoundingClientRect().height,0),
      total:element.scrollHeight, frame:element.parentElement.getBoundingClientRect().height,scrollWidth:document.documentElement.scrollWidth,
      image:surface.backgroundImage, paper:surface.backgroundColor, border:surface.borderTopWidth};
  });
  assert.ok(well.visible>=well.rows && well.total>well.visible && well.frame>=94 && well.scrollWidth<=780,JSON.stringify(well));
  assert.equal(well.image,'none');
  assert.equal(well.paper,'rgba(0, 0, 0, 0)');
  assert.equal(well.border,'0px');
  await rail.evaluate(node=>node.scrollTop=node.scrollHeight);
  await short.waitForFunction(()=>document.querySelector('#active-tutors').scrollTop>0);
  await screenshot(short,'sidebar-short',780);
  const phone=pages.find(({screen})=>screen.width===390).page;
  await phone.goto(base+'/#files/advisor');
  const phoneTabs=phone.getByRole('navigation',{name:'资料位置'});
  const far=phoneTabs.getByRole('button',{name:'课架验收专题 8',exact:true});
  await far.waitFor();
  assert.ok(await phoneTabs.evaluate(node=>node.scrollWidth>node.clientWidth&&document.documentElement.scrollWidth<=innerWidth));
  await far.click();
  await phone.getByRole('heading',{name:'课架验收专题 8',exact:true}).waitFor();
  assert.equal(await far.getAttribute('aria-pressed'),'true');
  assert.ok(await phoneTabs.evaluate(node=>node.scrollLeft>0));
  const old=legacyWelcome();
  await store.addMessage('advisor',old);
  await store.addMessage('advisor',{id:'old-student-copy',role:'user',text:'我在研究“伴知班主任”这个旧称的来源。'});
  const rawError='MindAlong raw legacy provider trace';
  await store.saveRun({id:'old-capture',teacherId:'advisor',userMessageId:'old-student-copy',status:'error',
    error:rawError,errorCode:'CAPTURE_FAILED'});
  for(const {page,screen} of pages){
    await page.goto(base+'/#chat/advisor');
    const original=page.locator('[data-message-id="advisor-welcome"]');
    await original.waitFor();
    const greeting=await original.ariaSnapshot();
    assert.equal((await original.locator('p').first().textContent()).trim(),old.text);
    const retained=page.locator('[data-message-id="old-student-copy"]');
    assert.match(await retained.innerText(),/研究“伴知班主任”/);
    await page.getByText('这次没有保存黑板画面。笔迹还在，可以再试一次。',{exact:false}).first().waitFor();
    const generated=await page.locator('.message-error').first().ariaSnapshot();
    assert.doesNotMatch(generated,/MindAlong|CAPTURE|技术错误/);
    await writeFile(path.join(directory,'legacy-visible-'+screen.width+'.json'),JSON.stringify({greeting,generated},null,2));
    await screenshot(page,'legacy-visible',screen.width);
  }
  assert.equal(store.getMessage('advisor',old.id).text,old.text);
  assert.equal(store.getRun('old-capture').error,rawError);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({evidence:'fixture',checks,screenshots},null,2));
}finally{
  await browser?.close();
  await app.close();
}
