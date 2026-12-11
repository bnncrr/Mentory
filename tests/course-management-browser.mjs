import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createApp} from '../server/app.mjs';

const proof=path.resolve(process.env.MENTORY_TEST_PROOF||'test-results/agy-fix-2026-12-01');
await fs.mkdir(proof,{recursive:true});
const output=await fs.mkdtemp(path.join(proof,'batch4-browser-'));
process.env.PLAYWRIGHT_BROWSERS_PATH=path.resolve('.tools/browsers');
const playwright=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const app=await createApp({dataDir:path.join(output,'workspace'),port:0,previousPort:0,mock:true});

try{
  const base=await app.listen();
  for(const engine of ['chromium','firefox']){
    const browser=await playwright[engine].launch();
    try{
      for(const [width,height] of [[1440,900],[780,844],[390,844]]){
        const {course,teacher}=await app.store.createCourse({name:'课程管理 '+engine+' '+width});
        const extra=await app.store.addCourseTeacher(course.id,{name:'练习老师'});
        const third=await app.store.addCourseTeacher(course.id,{name:'讨论老师'});
        const group=await app.store.createGroup(course.id,{name:'学习讨论',teacherIds:[teacher.id,extra.id]});
        const page=await browser.newPage({viewport:{width,height},hasTouch:width===390});
        try{
          page.setDefaultTimeout(10000);
          const dialog=page.locator('#modal'),details=page.locator('#conversation-details');
          const shot=name=>page.screenshot({path:path.join(output,engine+'-'+width+'-'+name+'.png'),animations:'disabled'});
          const chat=id=>base+'/#chat/'+encodeURIComponent(id);
          async function directory(){
            if(!await page.locator('#manage-courses').isVisible())await page.locator('#menu-toggle').click();
            await page.locator('#manage-courses').click();
            await dialog.getByRole('heading',{name:'管理课程'}).waitFor();
          }
          async function confirm(name,label){
            const form=dialog.locator('#confirm-danger'), submit=form.getByRole('button',{name:label,exact:true});
            assert.equal(await submit.isDisabled(),true);
            await dialog.getByText(/此操作不可恢复/).waitFor();
            await form.locator('input').fill('错误名称');
            assert.equal(await submit.isDisabled(),true);
            await form.locator('input').fill(name);
            assert.equal(await submit.isEnabled(),true);
            return submit;
          }
          await page.goto(chat(teacher.id));
          await details.waitFor();
          await directory();
          await dialog.locator('[data-rename-course][data-course-id="'+course.id+'"]').click();
          const renamed=course.name+' 新名称';
          await dialog.getByRole('textbox',{name:'课程名称'}).fill(renamed);
          await shot('重命名课程');
          await dialog.getByRole('button',{name:'保存名称'}).click();
          await dialog.waitFor({state:'hidden'});
          await page.locator('#header-title').getByText(renamed,{exact:true}).waitFor();

          await page.goto(chat(group.id));
          await details.click();
          await dialog.getByRole('button',{name:'编辑群名称与成员'}).click();
          await dialog.getByRole('textbox',{name:'群聊名称'}).fill('学习讨论新名称');
          await dialog.locator('input[value="'+third.id+'"]').check();
          await dialog.locator('input[value="'+extra.id+'"]').uncheck();
          await shot('编辑课程群');
          await dialog.getByRole('button',{name:'保存群聊'}).click();
          await dialog.waitFor({state:'hidden'});
          await details.getByText('学习讨论新名称',{exact:true}).waitFor();
          await details.click();
          await dialog.getByRole('button',{name:'解散课程群'}).click();
          await confirm('学习讨论新名称','确认解散');
          await shot('解散确认');
          await dialog.getByRole('button',{name:'取消',exact:true}).click();
          assert.equal(app.store.getGroups(course.id).length,1);
          await details.click();
          await dialog.getByRole('button',{name:'解散课程群'}).click();
          await (await confirm('学习讨论新名称','确认解散')).click();
          await page.waitForURL(chat(teacher.id));
          assert.equal(app.store.getGroups(course.id).length,0);

          await details.click();
          await dialog.getByRole('button',{name:'移除这位老师'}).click();
          const remove=await confirm(teacher.name,'确认移除');
          await shot('老师移除确认');
          await remove.click();
          await page.waitForURL(chat(extra.id));
          assert.equal(app.store.getCourse(course.id).teacherId,extra.id);
          await directory();
          await dialog.locator('[data-delete-course][data-course-id="'+course.id+'"]').click();
          const deletion=await confirm(renamed,'确认永久删除');
          await shot('永久删除确认');
          await deletion.click();
          await page.waitForURL(chat('advisor'));
          await page.reload();
          await page.locator('#pinned-advisor [aria-current=page]').waitFor({state:'attached'});
          assert.equal(app.store.getSnapshot().courses.some(item=>item.id===course.id),false);
          await assert.rejects(fs.stat(course.workDir),{code:'ENOENT'});
        }finally{await page.close();}
      }
      console.log(engine,browser.version(),output);
    }finally{await browser.close();}
  }
}finally{await app.close();}
