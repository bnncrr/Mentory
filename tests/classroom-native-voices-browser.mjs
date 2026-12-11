import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {CLASSROOM_TTS_CATALOG,createClassroomTtsModels} from '../server/classroom-tts-models.mjs';
import {initializeInputs,recoveryApp,stageRequest,submitVideoProposal,videoExecution} from './fixtures/classroom-recovery.mjs';
import {streamClassroomReply,classroomStreamReply} from './fixtures/classroom-model-stream.mjs';
import {waitFor} from './fixtures/tutor-wire.mjs';

process.env.PLAYWRIGHT_BROWSERS_PATH??=path.resolve('.tools/browsers');
const playwright=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const parent=path.resolve(process.env.MENTORY_TEST_PROOF||'test-results');
await mkdir(parent,{recursive:true});
const output=await mkdtemp(path.join(parent,'classroom-native-voices-'));
const realModelRoot=process.env.MENTORY_TEST_CLASSROOM_VOICE_ROOT;
const spec=CLASSROOM_TTS_CATALOG.find(item=>item.id==='kokoro-multi-lang-v1_1');
const voices=realModelRoot?spec.voiceIds:[0,2];
const [leadVoice,studentVoice]=voices;
const oldText='请先记录第一组读数。',newText='现在记录第二组读数！';
const topic='换一组条件时，怎样把变化记下来？';
const director=[];
const realOptions={};
await initializeInputs(output);
if(realModelRoot){
  const models=createClassroomTtsModels({dataDir:path.join(output,'data')},
    {root:realModelRoot,catalog:[spec],ignoreExternal:true,persistSelection:false,
      fetchImpl:()=>{throw Error('本地语音验收禁止模型下载');}});
  assert.ok(await models.pinModel(spec.id),'必须使用已安装的本机模型');
  realOptions.classroomTtsModels=models;
  realOptions.classroomTtsEngine=undefined;
  realOptions.classroomTtsPreflight=undefined;
  realOptions.classroomCover=async()=>undefined;
}
const substitute=(request)=>{
  const messages=request.messages.map(item=>typeof item.content==='string'?item.content:'').join('\n');
  const choose=request.tools?.some(item=>item.function?.name==='call_agent') &&
    !request.messages.some(item=>item.role==='tool');
  if(choose)director.push(messages);
  const chunks=[];
  streamClassroomReply({writeHead(){},write(chunk){chunks.push(chunk);},end(){}},'openai-completions',request.model,
    choose,{agentId:'student'});
  return new Response(chunks.join(''),{headers:{'Content-Type':'text/event-stream'}});
};
const {app,cloud,clips,voiceIds}=await recoveryApp(output,{availableVoices:voices,onDirector:substitute,onModel:phase=>{
  if(phase==='cast')return JSON.stringify({agents:[
    {role:'teacher',name:'本视频主讲',voice:'sid:'+leadVoice},
    {role:'assistant',name:'本视频助教',voice:'sid:'+leadVoice},
    {role:'student',name:'本视频同学',voice:'sid:'+studentVoice},
  ]});
  if(phase==='actions-1')return JSON.stringify([{type:'text',content:oldText},
    {type:'action',name:'discussion',params:{topic,agentId:'student'}}]);
},port:0,previousPort:0,host:'127.0.0.1',...realOptions});
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
function pcm(bytes){
  assert.equal(bytes.toString('ascii',0,4),'RIFF');
  const payload=bytes.subarray(44);
  assert.ok(payload.some(value=>value!==0),'WAV 含实际非零采样');
  return {rate:bytes.readUInt32LE(24),sha256:digest(bytes),size:bytes.length};
}
try{
  const base=await app.listen();
  const {course}=await app.store.createCourse({name:'原生课堂名册与录音验收',teacherName:'仅负责委托的老师'});
  const engines=process.argv.slice(2);
  for(const engine of engines.length?engines:['chromium','firefox']){
    const job=await submitVideoProposal(app,course,{title:'独立的观察练习',goal:'练习记录观测条件',
      sceneMix:['slide'],outline:['记录一组数据']},await videoExecution(app));
    const endpoint='/api/courses/'+encodeURIComponent(course.id)+'/videos/'+job.classroomId;
    const started=await stageRequest(app,endpoint+'/jobs/'+job.id,{action:'confirm',operationId:randomUUID()});
    assert.equal(started.status,200,JSON.stringify(started.value));
    await waitFor(()=>{
      const current=app.store.videoClassrooms.getJob(course.id,job.classroomId,job.id);
      if(current.status==='failed')assert.fail(current.failureCode+' '+current.failureMessage);
      return current.status==='published';
    },'归档实际发布');
    const version=app.store.videoClassrooms.detail(course.id,job.classroomId).classroom;
    const original=await stageRequest(app,version.artifactUrl);
    assert.equal(original.status,200);
    assert.deepEqual(original.value.agents.map(agent=>agent.role),['teacher','assistant','student']);
    const speech=original.value.scenes[0].actions.find(action=>action.type==='speech');
    assert.equal(speech.agentId,'teacher');
    assert.equal(Object.keys(original.value.audio).length,1);
    const media=(version,asset)=>version.artifactUrl.replace('/classroom?','/classroom/'+asset.path+'?');
    const wav=(await stageRequest(app,media(version,original.value.audio[speech.audioId]))).value;
    const audioBefore=pcm(wav);
    const modelCalls=cloud.length;
    const browser=await playwright[engine].launch();
    try{
      const page=await browser.newPage({viewport:{width:1440,height:900}});
      const unexpected=[];
      const requestErrors=[];
      const streams=[];
      page.on('pageerror',error=>requestErrors.push(error.message));
      page.on('response',reply=>{
        if(/\/stage\/(?:discussion|speech)$/.test(reply.url()))streams.push({url:new URL(reply.url()).pathname,status:reply.status(),
          ...(reply.url().endsWith('/discussion') && {stream:reply.text().catch(error=>String(error))})});
      });
      await page.route(/^https?:/,route=>{
        if(new URL(route.request().url()).origin===base)return route.continue();
        unexpected.push(route.request().url());
        return route.abort();
      });
      await page.addInitScript(()=>{
        const original=HTMLMediaElement.prototype.play;
        window.discussionPlayback=new Map();
        HTMLMediaElement.prototype.play=function(...args){
          const source=this.src;
          if(source.startsWith('data:audio/wav;base64,') && !window.discussionPlayback.has(source)){
            const audio=this;
            const observation={playing:false,time:0,ended:false};
            window.discussionPlayback.set(source,observation);
            const record=event=>{
              if(!event.isTrusted || audio.currentSrc!==source)return;
              if(event.type==='playing')observation.playing=true;
              if(event.type==='ended')observation.ended=true;
              observation.time=Math.max(observation.time,audio.currentTime);
              if(observation.ended)for(const type of types)audio.removeEventListener(type,record,true);
            };
            // A short clip may end and reset before a later Playwright poll.
            // Capture before the native ended handler clears the shared audio.
            const types=['playing','timeupdate','ended'];
            for(const type of types)audio.addEventListener(type,record,true);
          }
          return original.apply(this,args);
        };
      });
      const iframe=page.locator('#video-classroom iframe[data-ready=true]');
      const stage=iframe.contentFrame();
      const address=base+'/#video/'+encodeURIComponent(course.id)+'/'+job.classroomId;
      await page.goto(address);
      await stage.getByRole('button',{name:'播放',exact:true}).click();
      await stage.getByRole('button',{name:'加入讨论',exact:true}).waitFor({timeout:20000});
      const beforeJoin=director.length;
      assert.equal(streams.length,0,'加入前不请求讨论和声音');
      const caption=stage.getByText(classroomStreamReply,{exact:true}).filter({visible:true}).first()
        .waitFor().then(()=>null,error=>error);
      const response=page.waitForResponse(r=>r.url().endsWith('/stage/speech'));
      await stage.getByRole('button',{name:'加入讨论',exact:true}).click();
      const sound=await response.catch(async error=>{
        console.error(JSON.stringify({streams:await Promise.all(streams.map(async r=>({...r,stream:await r.stream}))),
          director:director.length-beforeJoin,requestErrors,unexpected}));
        await page.screenshot({path:path.join(output,engine+'-discussion-failed.png')});
        throw error;
      });
      assert.equal(sound.status(),200,await sound.text());
      const payload=sound.request().postDataJSON();
      assert.equal(payload.agentId,'student');
      assert.equal(payload.text,classroomStreamReply);
      assert.ok(director.slice(beforeJoin).some(prompt=>/name: "本视频助教", role: assistant, priority: 7/.test(prompt) &&
        /name: "本视频同学", role: student, priority: 5/.test(prompt) && prompt.includes('initiator ("student")')));
      const discussionWav=Buffer.from((await sound.json()).base64,'base64');
      const discussion=pcm(discussionWav);
      const discussionPlayback=await waitFor(()=>stage.locator('body').evaluate((node,source)=>{
        const observed=node.ownerDocument.defaultView.discussionPlayback.get(source);
        return observed?.playing && observed.time>0 && observed;
      },'data:audio/wav;base64,'+discussionWav.toString('base64')),'浏览器实际播放并推进了本次讨论音频');
      const captionError=await caption;
      if(captionError)throw captionError;
      if(!realModelRoot)assert.deepEqual(voiceIds.slice(-2),[leadVoice,studentVoice]);
      await page.screenshot({path:path.join(output,engine+'-discussion.png')});

      await page.goto(address);
      const editMode=stage.getByRole('switch',{name:'编辑'});
      const dock=stage.getByTestId('edit-dock');
      const script=stage.getByRole('region',{name:'讲解脚本'}).getByPlaceholder('输入这一句讲解…').first();
      const enterEdit=async({saving=false}={})=>{
        await editMode.click();
        await dock.waitFor();
        if(!saving && await dock.getAttribute('data-collapsed')==='true')await stage.getByRole('button',{name:'展开底栏',exact:true}).click();
        await script.waitFor({state:saving?'attached':'visible'});
      };
      const archiveCourse=async archived=>{
        const changed=await page.request.post(base+'/api/courses/'+encodeURIComponent(course.id)+'/archive',{data:{archived}});
        assert.ok(changed.ok(),await changed.text());
        if(archived){
          await stage.getByRole('switch',{name:/^(编辑|完成编辑)$/}).first().waitFor({state:'detached',timeout:10000});
          await dock.waitFor({state:'hidden'});
        }else await editMode.waitFor({timeout:10000});
      };
      await enterEdit();
      assert.equal(await script.inputValue(),oldText);
      const save=stage.getByRole('button',{name:'保存新版本',exact:true});
      if(!realModelRoot){
        const beforeArchive=await iframe.getAttribute('src');
        const unsaved='这一句还没点击保存。';
        await script.fill(unsaved);
        assert.equal(await script.evaluate(field=>field.ownerDocument.activeElement===field),true);
        await archiveCourse(true);
        assert.equal(await save.count(),0);
        assert.equal(app.store.videoClassrooms.detail(course.id,job.classroomId).classroom.artifactId,version.artifactId);
        await stage.getByRole('button',{name:'播放',exact:true}).click();
        await stage.getByText(oldText,{exact:true}).filter({visible:true}).first().waitFor();
        assert.equal(await stage.getByText(unsaved,{exact:true}).count(),0,'只读回看不得播放未保存的文字');
        await stage.getByRole('button',{name:'暂停',exact:true}).click();
        await archiveCourse(false);
        await enterEdit();
        assert.equal(await script.inputValue(),unsaved,'归档再恢复同一版，未离开输入框的字仍在');
        assert.equal(await iframe.getAttribute('src'),beforeArchive,'换权限而不换同一个课堂播放器');
        await stage.locator('[data-mentory-edit-layer]').getByRole('switch',{name:'完成编辑'}).click();
        await dock.waitFor({state:'hidden'});
        for(let index=0;index<2;index++){
          await archiveCourse(true);
          await archiveCourse(false);
        }
        await enterEdit();
        assert.equal(await script.inputValue(),unsaved,'已离开编辑、再次归档也不覆盖停放的讲稿');

        const early=[];
        const capture=request=>{if(request.url().endsWith('/edit'))early.push(request);};
        page.on('request',capture);
        const routeSave=async route=>{
          await route.fulfill({status:503,json:{error:'输入法尚未确认时不应发出保存。'}});
        };
        await page.route('**/edit',routeSave);
        try{
          const suffix='读数！', prefix=newText.slice(0,-suffix.length), composing=' du shu';
          await script.fill(prefix);
          await script.evaluate((field,{prefix,composing})=>{
            const w=field.ownerDocument.defaultView;
            // Only the prefix is confirmed when composition starts. The pinyin
            // appears through a composing input at that caret, not a prior fill.
            field.setSelectionRange(prefix.length,prefix.length);
            field.dispatchEvent(new w.CompositionEvent('compositionstart',{bubbles:true,data:''}));
            field.dispatchEvent(new w.CompositionEvent('compositionupdate',{bubbles:true,data:composing}));
            Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype,'value').set.call(field,prefix+composing);
            field.dispatchEvent(new w.InputEvent('input',{bubbles:true,inputType:'insertCompositionText',data:composing,isComposing:true}));
          },{prefix,composing});
          assert.equal(await script.inputValue(),prefix+composing);
          await save.dispatchEvent('click');
          await stage.getByRole('status').filter({hasText:'请先确认输入法里的文字，再保存。'}).waitFor({timeout:4000});
          assert.equal(await stage.getByRole('dialog',{name:'正在保存课堂',exact:true}).count(),0,
            '输入法组合未确认时不读取草稿或关闭输入');
          await script.evaluate(field=>field.blur());
          assert.equal(await script.evaluate(field=>field.ownerDocument.activeElement===field),false);
          await script.evaluate((field,{text,suffix})=>{
            const w=field.ownerDocument.defaultView;
            field.dispatchEvent(new w.CompositionEvent('compositionend',{bubbles:true,data:suffix}));
            Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype,'value').set.call(field,text);
            field.dispatchEvent(new w.InputEvent('input',{bubbles:true,inputType:'insertFromComposition',data:suffix}));
          },{text:newText,suffix});
          assert.deepEqual(early,[]);
        }finally{
          await page.unroute('**/edit',routeSave);
          page.off('request',capture);
        }
      }else{
        await script.fill(newText.slice(0,-1));
        await script.press('End');
        await page.keyboard.insertText(newText.slice(-1));
      }
      assert.equal(await script.inputValue(),newText);
      let retryId;
      if(!realModelRoot){
        const arrived=Promise.withResolvers(),release=Promise.withResolvers();
        await page.route('**/edit',async route=>{
          arrived.resolve(route.request().postDataJSON());
          await release.promise;
          await route.abort('failed');
        },{times:1});
        try{
          await save.dispatchEvent('click');
          const submitted=await arrived.promise;
          retryId=submitted.operationId;
          assert.equal(submitted.nativeDraft.scenes[0].actions.find(action=>action.id===speech.id).text,newText,
            '用原生输入的最终中文，而不是失焦时的临时拼音');
          assert.equal(await script.evaluate(field=>{
            field.focus();
            return field.ownerDocument.activeElement===field;
          }),false,'保存尚未返回，不能继续输入并在换版时丢掉输入');
        }finally{release.resolve();}
        await stage.getByRole('status').filter({hasText:'课堂服务暂时不可用，请重试。'}).waitFor();
        assert.equal(await script.inputValue(),newText);
        assert.equal(app.store.videoClassrooms.detail(course.id,job.classroomId).classroom.artifactId,version.artifactId);
        await archiveCourse(true);
        await archiveCourse(false);
        await enterEdit();
        assert.equal(await script.inputValue(),newText,'恢复后仍能重试原先没有保存成功的版本');
      }
      const refresh=Promise.withResolvers(),finishRefresh=Promise.withResolvers();
      if(!realModelRoot)await page.route(url=>url.pathname===endpoint,async route=>{
        refresh.resolve();
        await finishRefresh.promise;
        await route.continue();
      },{times:1});
      const responseSaved=page.waitForResponse(r=>r.url().endsWith('/edit'));
      await stage.getByRole('button',{name:'保存新版本',exact:true}).click();
      const status=await responseSaved;
      assert.ok(status.ok(),await status.text());
      if(!realModelRoot)try{
        assert.equal(status.request().postDataJSON().operationId,retryId);
        await refresh.promise;
        await stage.getByRole('dialog',{name:'正在保存课堂',exact:true}).waitFor({timeout:3500});
        assert.equal(await script.evaluate(field=>{
          field.focus();
          return field.ownerDocument.activeElement===field;
        }),false,'直到新版本打开前，不能再修改即将关闭的旧编辑帧');
        const waitingFrame=await iframe.getAttribute('src');
        await archiveCourse(true);
        assert.equal(await iframe.getAttribute('src'),waitingFrame,'保存后的详情仍可回到同一个、现在只读的课堂');
        await stage.getByRole('dialog',{name:'正在保存课堂',exact:true}).waitFor({state:'hidden'});
        await archiveCourse(false);
        await enterEdit({saving:true});
        await stage.getByRole('dialog',{name:'正在保存课堂',exact:true}).waitFor();
        assert.equal(await script.evaluate(field=>{
          field.focus();
          return field.ownerDocument.activeElement===field;
        }),false,'恢复编辑后，原保存仍在等待时不接受会丢失的新输入');
        await archiveCourse(true);
      }finally{finishRefresh.resolve();}
      const revision=(await status.json()).classroom;
      assert.equal(revision.version,version.version+1);
      assert.notEqual(revision.artifactId,version.artifactId);
      const updated=(await stageRequest(app,revision.artifactUrl)).value;
      const line=updated.scenes[0].actions.find(action=>action.id===speech.id);
      assert.equal(line.text,newText);
      assert.equal(line.agentId,speech.agentId);
      const updatedWave=pcm((await stageRequest(app,media(revision,updated.audio[line.audioId]))).value);
      assert.notEqual(updatedWave.sha256,audioBefore.sha256);
      assert.equal(pcm((await stageRequest(app,media(version,original.value.audio[speech.audioId]))).value).sha256,audioBefore.sha256);
      assert.equal(cloud.length,modelCalls,'语音补录不发生成请求');
      if(!realModelRoot)assert.equal(clips.at(-1),newText);
      const latest=page.locator('iframe[data-ready=true][data-artifact*="artifactId='+revision.artifactId+'"]');
      await latest.waitFor();
      if(!realModelRoot){
        assert.equal(await editMode.count(),0,'保存已完成，但归档中的新版本仍不可编辑');
        await archiveCourse(false);
      }
      await stage.getByRole('button',{name:'播放',exact:true}).click();
      await stage.locator('#mentory-narration').evaluate(audio=>new Promise(resolve=>{
        if(audio.currentTime>0)resolve();else audio.addEventListener('timeupdate',resolve,{once:true});
      }));
      await stage.getByText(newText,{exact:true}).filter({visible:true}).first().waitFor();
      await page.screenshot({path:path.join(output,engine+'-edited.png')});
      await page.locator('[data-video-version]').selectOption({label:'第 '+version.version+' 版'});
      await page.locator('iframe[data-ready=true][data-artifact*="artifactId='+version.artifactId+'"]' ).waitFor();
      assert.equal(await stage.getByRole('switch',{name:'编辑'}).count(),0);
      assert.deepEqual(unexpected,[]);
      assert.deepEqual(requestErrors,[]);
      const result={browser:engine,version:browser.version(),localModel:realModelRoot?spec.id:'synthetic',
        recordedVoice:leadVoice,discussionVoice:studentVoice,old:audioBefore,discussion,discussionPlayback,updated:updatedWave,newVersion:revision.version};
      await writeFile(path.join(output,engine+'.json'),JSON.stringify(result,null,2));
      console.log(JSON.stringify({...result,output}));
    }finally{await browser.close();}
  }
}finally{await app.close();}
