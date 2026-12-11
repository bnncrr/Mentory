import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import {createApp} from '../server/app.mjs';

const proof=path.resolve('test-results/agy-fix-2026-12-01');
await fs.mkdir(proof,{recursive:true});
const output=await fs.mkdtemp(path.join(proof,'batch2-browser-'));
const received=[];
const provider=http.createServer((request,response)=>{
  received.push({url:request.url,authorization:request.headers.authorization});
  response.writeHead(200,{'Content-Type':'application/json'});
  response.end(JSON.stringify({data:[{id:'qwen3.5:4b'}]}));
});
await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
const endpoint='http://127.0.0.1:'+provider.address().port+'/v1';
process.env.PLAYWRIGHT_BROWSERS_PATH=path.resolve('.tools/browsers');
const playwright=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const app=await createApp({port:0,dataDir:path.join(output,'workspace'),mock:false,keyFile:'',previousPort:0});
try {
  const base=await app.listen();
  for(const engine of ['chromium','firefox']){
    const browser=await playwright[engine].launch();
    try{
      for(const [width,height] of [[1440,900],[780,844],[390,844]]){
        const page=await browser.newPage({viewport:{width,height}});
        try{
          await page.route(/^https?:/,route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
          await page.goto(base+'/#chat/advisor');
          const model=page.locator('#composer-model-button'), dialog=page.locator('#modal');
          if(await model.getAttribute('data-unconfigured')===null){
            if(!await page.locator('#settings-button').isVisible())await page.locator('#menu-toggle').click();
            await page.locator('#settings-button').click();
          }else await model.click();
          const form=dialog.locator('#settings-form');
          const protocol=form.locator('[name=protocol]'), vision=form.locator('[name=supportsImages]'), name=form.locator('[name=model]');
          await form.locator('[name=id]').selectOption('new');
          assert.match(await protocol.locator('option[value=ollama]').textContent(),/本机 Ollama/);
          await protocol.selectOption('ollama');
          assert.equal(await form.locator('[name=baseUrl]').inputValue(),'http://127.0.0.1:11434/v1');
          assert.equal(await form.locator('[name=apiKey]').inputValue(),'');
          assert.equal(await vision.isChecked(),false);
          await page.screenshot({path:path.join(output,engine+'-'+width+'-Ollama.png'),animations:'disabled'});

          for(const item of ['anthropic-messages','openai-responses']){
            await protocol.selectOption(item);
            assert.equal(await vision.isChecked(),true);
          }
          await vision.uncheck();
          await name.fill('gpt-4o');
          assert.equal(await vision.isChecked(),false);
          await page.screenshot({path:path.join(output,engine+'-'+width+'-读图偏好.png'),animations:'disabled'});
          await protocol.selectOption('ollama');
          await form.locator('[name=baseUrl]').fill(endpoint);
          const before=received.length;
          await form.getByRole('button',{name:'读取模型列表'}).click();
          await page.waitForFunction(()=>document.querySelector('#connection-list-status').textContent.includes('已读取'));
          assert.equal(await name.inputValue(),'qwen3.5:4b');
          assert.deepEqual(received.slice(before),[{url:'/v1/models',authorization:undefined}]);
          const saved=page.waitForResponse(response=>response.url()===base+'/api/settings'&&response.request().method()==='POST');
          await form.getByRole('button',{name:'保存并使用'}).click();
          const result=await saved;
          assert.ok(result.ok());
          assert.equal((await result.json()).protocol,'openai-completions');
        }finally{await page.close();}
      }
      console.log(engine,browser.version(),output);
    }finally{await browser.close();}
  }
}finally{
  await app.close();
  await new Promise(resolve=>provider.close(resolve));
}
