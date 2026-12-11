import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {test} from 'node:test';
import {parseArgs} from 'node:util';
import {exportClassroomHtml} from '../server/classroom-export.mjs';
import {portableFixture} from './fixtures/classroom-portable.mjs';

const {values:{browser:browserName='firefox'}}=parseArgs({options:{browser:{type:'string'}}});
assert.ok(['firefox','chromium'].includes(browserName));
process.env.PLAYWRIGHT_BROWSERS_PATH ||= path.resolve('.tools/browsers');
const playwright=createRequire(import.meta.url)('../.tools/node_modules/playwright');

test('离线原生测验单独检查多选、零分题和简答',async t=>{
  const fixture=await portableFixture(t);
  const {metadata,owner}=await fixture.createRoom({edit:manifest=>{
    const questions=manifest.scenes.find(scene=>scene.type==='quiz').content.questions;
    questions[0].points=0;
    questions.push({id:'short',type:'short_answer',question:'写出判断依据。',answer:['说明倍增关系。']});
  }});
  const file=path.join(fixture.directory,'test.html');
  await writeFile(file,await exportClassroomHtml(fixture.store.dataDir,owner(),metadata));
  const browser=await playwright[browserName].launch();
  try{
    const page=await browser.newPage();
    const errors=[],remote=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.route(/^https?:/,route=>{
      remote.push(route.request().url());
      return route.abort();
    });
    await page.goto(pathToFileURL(file).href);
    await page.getByTestId('next').click();
    const cards=page.getByTestId('quiz-question');
    const single=cards.nth(0),multiple=cards.nth(1),short=cards.nth(2);
    const multiCheck=multiple.getByTestId('quiz-check');
    const multiFeedback=multiple.getByTestId('quiz-check-feedback');
    const checkboxes=multiple.getByRole('checkbox');
    const [first,distractor,last]=[checkboxes.nth(0),checkboxes.nth(1),checkboxes.nth(2)];
    await multiCheck.click();
    assert.equal(await multiFeedback.innerText(),'请选择答案。');
    await last.check();
    await multiCheck.click();
    assert.equal(await multiFeedback.innerText(),'答案暂不正确。');
    await first.check();
    await distractor.check();
    await multiCheck.click();
    assert.equal(await multiFeedback.innerText(),'答案暂不正确。');
    assert.equal(await multiple.getByTestId('quiz-feedback').count(),0);
    await distractor.uncheck();
    assert.equal(await multiFeedback.innerText(),'');
    await multiCheck.click();
    assert.equal(await multiFeedback.innerText(),'回答正确。');
    assert.equal(await page.getByTestId('quiz-score').count(),0);

    const firstRadio=single.getByRole('radio').first();
    const singleFeedback=single.getByTestId('quiz-check-feedback');
    await firstRadio.check();
    await single.getByTestId('quiz-check').click();
    assert.match(await singleFeedback.innerText(),/^回答正确。/);
    await last.uncheck();
    assert.equal(await multiFeedback.innerText(),'');
    assert.match(await singleFeedback.innerText(),/^回答正确。/);
    await last.check();

    assert.equal(await short.getByTestId('quiz-check').count(),0);
    const draft=short.locator('textarea');
    await draft.fill('先写下输入和读数。');
    await short.getByTestId('quiz-reveal').click();
    await short.getByTestId('quiz-reference').getByText('说明倍增关系。',{exact:true}).waitFor();
    assert.equal(await draft.isEditable(),true);
    const submit=page.getByTestId('quiz-submit');
    assert.equal(await submit.innerText(),'提交测验');
    await submit.click();
    assert.match(await page.getByTestId('quiz-score').innerText(),/1\s*\/\s*1$/);
    assert.equal(await cards.getByTestId('quiz-check').count(),0);
    await page.getByTestId('quiz-retry').click();
    assert.equal(await multiFeedback.innerText(),'');
    assert.equal(await singleFeedback.innerText(),'');
    assert.equal(await firstRadio.isChecked(),false);
    assert.equal(await first.isChecked(),false);
    assert.equal(await draft.inputValue(),'');
    assert.deepEqual(errors,[]);
    assert.deepEqual(remote,[]);
  }finally{await browser.close();}
});
