import assert from 'node:assert/strict';
import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import path from 'node:path';
import {createApp} from '../server/app.mjs';
import {prepareClassroomArtifact} from '../server/classroom-artifact.mjs';
import {nativeFixture} from './fixtures/classroom-native.mjs';
import {seedVideo} from './fixtures/classroom-portable.mjs';
import {streamClassroomReply, classroomStreamReply} from './fixtures/classroom-model-stream.mjs';

process.env.PLAYWRIGHT_BROWSERS_PATH = path.resolve('.tools/browsers');
const browsers = createRequire(import.meta.url)('../.tools/node_modules/playwright');
const proof = process.env.MENTORY_TEST_PROOF || path.resolve('test-results');
const old = 'CONTINUATION_OLD';
const middle = 'CONTINUATION_MIDDLE';
const delayed = 'CONTINUATION_DELAYED';
const last = 'CONTINUATION_LAST';
const oldText = '请先记录第一次观察的读数。';
const notice = '老师未能完成回应，请重试。';
const interrupted = '数据流意外中断,讨论未能完成。请重新尝试。';
const providerError = 'FIXTURE_PRIVATE_CONTINUATION_ERROR';
const encoder = new TextEncoder();
const endpoint = url => url.endsWith('/stage/discussion');
const prompt = request => request.postDataJSON()?.messages?.filter(message => message.role === 'user')
  .at(-1)?.parts?.map(part => part.text).join('');
const chunk = (model, content) => 'data: '+JSON.stringify({
  id:'old', object:'chat.completion.chunk', created:1, model,
  choices:[{index:0, delta:{role:'assistant', content}, finish_reason:null}],
})+'\n\n';

function observeStage() {
  if(parent === window)return;
  const evidence = window.__continuation = {keys:[],bridge:[],wire:{}};
  const readers = new Map();
  addEventListener('keydown', event => {
    if(event.isTrusted && ['Enter','t','T'].includes(event.key))
      evidence.keys.push({key:event.key,value:event.target?.value,at:Date.now()});
  }, true);
  addEventListener('message', ({data,source,origin}) => {
    if(!data || source !== parent || origin !== location.origin || !/^[a-f0-9-]{12,64}$/.test(data.id))return;
    // The init hook may run in the frame before its navigated URL is available.
    const player=window.frameElement;
    if(!player || player.contentWindow !== window || player.dataset.engine!=='openmaic-stage' ||
      data.artifact !== player.dataset.artifact || data.instance !== player._instance)return;
    if(!['stage-stream-start','stage-stream-chunk','stage-stream-end','stage-response'].includes(data.type))return;
    evidence.bridge.push({id:data.id,type:data.type,status:data.response?.status,error:data.error,at:Date.now()});
    if(data.type === 'stage-stream-start'){
      readers.set(data.id,new TextDecoder('utf-8',{fatal:true}));
      evidence.wire[data.id]='';
    }else if(data.type === 'stage-stream-chunk'){
      const reader=readers.get(data.id);
      if(reader)evidence.wire[data.id]+=reader.decode(data.chunk,{stream:true});
    }else if(data.type === 'stage-stream-end'){
      const reader=readers.get(data.id);
      if(reader)evidence.wire[data.id]+=reader.decode();
      readers.delete(data.id);
    }
  });
}

function observeHost() {
  if(window !== top)return;
  window.__continuationHost=[];
  addEventListener('message',({data,source,origin})=>{
    const player=document.querySelector('#video-classroom iframe');
    if(!player || source !== player.contentWindow || origin !== location.origin ||
      data?.artifact !== player.dataset.artifact || data.instance !== player._instance ||
      !/^[a-f0-9-]{12,64}$/.test(data.id))return;
    if(data.type === 'stage-cancel' || data.type === 'stage-request' && data.operation === 'discussion')
      window.__continuationHost.push({type:data.type,id:data.id,instance:data.instance,artifact:data.artifact,
        replaces:data.value?.replaces ?? null});
  });
}

function sseEvents(wire) {
  // Match the locked native Stage: only blank-line-terminated data is consumed.
  const frames = wire.split('\n\n');
  assert.equal(frames.pop(),'', 'discussion stream ended inside a Stage frame');
  return frames.flatMap(frame => {
    if(!frame.trim() || frame.startsWith(':'))return [];
    const data = frame.split('\n').find(line => line.startsWith('data: '));
    return data ? [JSON.parse(data.slice(6))] : [];
  });
}

async function run(engine, mode) {
  const id = `${engine}-${mode}`;
  const events = [];
  const note = (event, data={}) => {
    events.push({event, at:Date.now(), ...data});
    console.log(JSON.stringify({id, ...events.at(-1)}));
  };
  const root = await mkdtemp(path.join(await realpath(tmpdir()),'mentory-continuation-'));
  const cancel = Promise.withResolvers();
  const release = Promise.withResolvers();
  const gaps = mode==='double-gap'?2:mode==='before-admission'?1:0;
  const burst = gaps>0;
  const reading = Array.from({length:gaps},()=>Promise.withResolvers());
  const lastIndex = mode==='after-eof'?1:2+2*gaps;
  const waiting = Array.from({length:lastIndex+1}, () => Promise.withResolvers());
  const closed = Array.from({length:lastIndex+1}, () => Promise.withResolvers());
  const middleClosed = Promise.withResolvers();
  const modelCalls = [];
  const posts = [];
  const arrivals = [];
  let app, browser, page, frame, base, source, held = false, settled = false;
  let arrived = 0;
  const requestContext = new AsyncLocalStorage();
  const addAbortListener = AbortSignal.prototype.addEventListener;
  const server = createServer({requestTimeout:0}, (req,res) => {
    if(req.method !== 'POST' || !endpoint(req.url))return app.handleRequest(req,res);
    const index = arrived++;
    arrivals.push({bridge:req.headers['x-mentory-stage-discussion'],replaces:req.headers['x-mentory-stage-replaces']??null});
    note('host-arrival',{index,...arrivals.at(-1),settled});
    // Record the bytes actually written by the HTTP handler. Chromium's
    // Playwright Response.finished() can remain pending after the browser has
    // consumed EOF, especially when several POSTs have the same URL.
    const written=[];
    for(const method of ['write','end']){
      const original=res[method];
      res[method]=function(...args){
        const [chunk,encoding]=args;
        if(typeof chunk==='string')written.push(Buffer.from(chunk,typeof encoding==='string'?encoding:'utf8'));
        else if(chunk instanceof Uint8Array)written.push(Buffer.from(chunk));
        return Reflect.apply(original,this,args);
      };
    }
    if(reading[index-2]){
      // A slow request body: the next Enter cancels this POST before admission.
      // Keep the real route, disconnect listener and room ownership checks.
      const read=req[Symbol.asyncIterator].bind(req);
      req[Symbol.asyncIterator]=async function*(){
        for await(const chunk of read())yield chunk;
        reading[index-2].resolve();
        await Promise.race([new Promise(resolve=>res.once('close',resolve)),release.promise]);
      };
    }
    res.once('close', () => {
      note('host-close',{index,status:res.statusCode,finished:res.writableFinished,settled});
      closed[index]?.resolve({finished:res.writableFinished,status:res.statusCode,wire:Buffer.concat(written).toString('utf8')});
      if(mode === 'while-waiting' && index === 1)middleClosed.resolve(res.writableFinished);
    });
    requestContext.run(index, () => app.handleRequest(req,res));
  });
  const bound = async (promise, label) => {
    const signal = AbortSignal.timeout(12000);
    return Promise.race([promise, new Promise((_,reject) => {
      signal.addEventListener('abort', () => reject(new Error(label)), {once:true});
    })]);
  };
  try {
    // Passively observe the route registering the queued request's disconnect
    // listener. A TCP arrival alone does not show that room admission ran.
    AbortSignal.prototype.addEventListener = function(type,...args) {
      const result = Reflect.apply(addAbortListener,this,[type,...args]);
      const index = requestContext.getStore();
      const caller = index > 0 && type === 'abort' && new Error().stack.split('\n')[2]?.trim();
      if(caller && caller.includes('/server/app.mjs:') && waiting[index]){
        note('host-waiting',{index,settled,caller});
        waiting[index].resolve();
      }
      return result;
    };
    app = await createApp({httpServer:server,host:'127.0.0.1',port:0,previousPort:0,dataDir:root,keyFile:'',mock:false,
      classroomTtsModels:{pin(){throw Error('visible-text fixture');},close(){}},
      classroomFetch(url,init){
        assert.equal(url,base+'/v1/chat/completions');
        assert.equal(init.headers.get('authorization'),null);
        assert.equal(init.headers.get('x-api-key'),null);
        const body = JSON.parse(init.body);
        const tag = [last,delayed,middle,old].find(value => init.body.includes(value));
        const index = requestContext.getStore();
        assert.ok(Number.isInteger(index),'model call belongs to an actual classroom HTTP request');
        const director = body.tools?.some(tool => tool.function?.name === 'call_agent');
        const prior = body.messages?.some(message => message.role === 'tool');
        modelCalls.push({index, tag, director, settled});
        note('model-call', modelCalls.at(-1));
        if(index === 0 && !director && !held){
          held = true;
          return new Response(new ReadableStream({
            start(controller){
              source = controller;
              controller.enqueue(encoder.encode(chunk(body.model, JSON.stringify([{type:'text',content:oldText}]))));
            },
            async cancel(){
              note('source-cancel-start');
              cancel.resolve();
              await release.promise;
              settled = true;
              note('source-cancel-settled');
            },
          }),{headers:{'content-type':'text/event-stream'}});
        }
        let wire = '';
        // Only the final fixture turn requests a soft close. Stage creates its
        // native Continue discussion control from the drained done outcome,
        // not from a text delta, a cue_user frame, or transport EOF by itself.
        const tool = director && (prior ? index === lastIndex && {
          name:'close_session', arguments:JSON.stringify({endReason:'lesson_complete'}),
        } : true);
        streamClassroomReply({writeHead(){},write(part){wire+=part;},end(){}},
          'openai-completions',body.model,tool);
        return new Response(wire,{headers:{'content-type':'text/event-stream'}});
      },
    });
    base = await app.listen();
    const host = new URL(base);
    assert.equal(host.hostname,'127.0.0.1');
    assert.ok(!['3210','3211'].includes(host.port));
    const settings = await fetch(base+'/api/settings',{method:'POST',
      headers:{'Content-Type':'application/json','X-Mentory-Workspace':app.store.getWorkspace().id},
      body:JSON.stringify({id:'new',protocol:'openai-completions',baseUrl:base+'/v1',model:'fixture-continuation'})});
    assert.equal(settings.status,200);
    const {course} = await app.store.createCourse({name:'课堂接续合成验收'});
    const room = randomUUID(), scope = {courseId:course.id,classroomId:room,strict:true};
    const fixture = await nativeFixture(scope);
    try { await seedVideo(app.store,course,await prepareClassroomArtifact(fixture.artifactFile,scope),{id:room}); }
    finally { await fixture.cleanup(); }

    // A system proxy can keep the origin stream alive after Firefox aborts it.
    // Observe the actual browser-to-loopback disconnect in this isolated profile.
    browser = await browsers[engine].launch(engine === 'firefox'
      ? {firefoxUserPrefs:{'network.proxy.no_proxies_on':host.hostname}} : {});
    note('browser',{version:browser.version()});
    page = await browser.newPage({locale:'zh-CN',viewport:{width:1440,height:900}});
    page.setDefaultTimeout(12000);
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    page.on('request', req => {
      if(req.method() === 'POST' && endpoint(req.url())){
        posts.push({tag:prompt(req),bridge:req.headers()['x-mentory-stage-discussion'],
          replaces:req.headers()['x-mentory-stage-replaces']??null});
        note('browser-post',posts.at(-1));
      }
    });
    await page.addInitScript(observeStage);
    await page.addInitScript(observeHost);
    await page.goto(base+'/#video/'+course.id+'/'+room);
    const iframe = page.locator('iframe[data-engine=openmaic-stage][data-ready=true]');
    const stage = iframe.contentFrame();
    const box = stage.getByRole('textbox',{name:'课堂提问'});
    const drawer = stage.locator('.mentory-chat-drawer');
    const observe = async (fn,arg) => (await frame.waitForFunction(fn,arg,{timeout:12000})).dispose();

    const stageRequests = async () => page.evaluate(() => window.__continuationHost);
    const responseFor = (tag,accept=()=>true) => {
      const pending = page.waitForResponse(res => endpoint(res.url()) && res.request().method() === 'POST' &&
        prompt(res.request()) === tag && accept(res));
      void pending.catch(() => {});
      return pending;
    };
    const send = async tag => {
      await box.click();
      await box.press('ControlOrMeta+a');
      if(burst)await box.fill(tag);
      else await box.pressSequentially(tag);
      assert.equal(await box.inputValue(),tag);
      await box.press('Enter');
    };
    await stage.getByRole('button',{name:'播放',exact:true}).click();
    await stage.locator('[data-recorded-preview=true]').first().waitFor();
    frame = await (await iframe.elementHandle()).contentFrame();
    if(burst)await observe(()=>document.getElementById('mentory-narration')?.currentTime>.6);
    await stage.getByRole('button',{name:'中途插话',exact:true}).click();
    const stop=burst && await frame.evaluate(()=>{
      const audio=document.getElementById('mentory-narration');
      window.__continuation.plays=[];
      document.addEventListener('playing',({target})=>{
        if(target.id==='mentory-narration')window.__continuation.plays.push({src:target.currentSrc,time:target.currentTime});
      },true);
      return {src:audio.currentSrc,time:audio.currentTime};
    });
    const firstResponse = responseFor(old);
    await send(old);
    const first = await firstResponse;
    assert.equal(first.status(),200);
    const {artifact,instance}=await iframe.evaluate(player=>{
      const params=new URL(player.src).searchParams;
      return {artifact:params.get('artifact'),instance:params.get('instance')};
    });
    assert.match(instance,/^[a-f0-9]{32}$/);
    assert.equal(await iframe.getAttribute('data-artifact'),artifact);
    const oldRequest = (await stageRequests()).find(row=>row.type==='stage-request');
    assert.ok(oldRequest,'the first discussion originated in the current Stage');
    const {id:oldId}=oldRequest;
    assert.equal(first.request().headers()['x-mentory-stage-discussion'],`${instance}.${oldId}`);
    await drawer.getByText(oldText,{exact:false}).filter({visible:true}).first().waitFor();
    note('old-visible',{text:oldText});
    if(mode === 'after-eof'){
      source.enqueue(encoder.encode('data: '+JSON.stringify({error:{message:providerError,type:'invalid_request_error'}})+'\n\n'));
      const oldTransport=await bound(closed[0].promise,'old HTTP EOF');
      assert.equal(oldTransport.finished,true);
      assert.equal(oldTransport.status,200);
      await observe(id => window.__continuation.bridge.some(row => row.id===id && row.type==='stage-stream-end' && !row.error),oldId);
      await stage.getByText(notice,{exact:true}).filter({visible:true}).first().waitFor();
      await bound(cancel.promise,'old source cancellation');
      assert.equal(settled,false);
      assert.doesNotMatch(await drawer.innerText(),new RegExp(providerError));
      note('old-eof-and-notice',{notice,settled});
    }else{
      await page.keyboard.press('t');
      await send(middle);
      await bound(waiting[1].promise,'middle reserved while old source is still cleaning');
      await bound(cancel.promise,'old source cancellation');
      assert.equal(modelCalls.some(call => call.index !== 0),false);
      // Wait for the old editor to leave before reopening it with T.
      await box.waitFor({state:'detached'});
      for(const [i,gate] of reading.entries()){
        await page.keyboard.press('t');
        await send(delayed+i);
        await bound(gate.promise,'delayed question reached the host');
        await box.waitFor({state:'detached'});
      }
    }

    assert.equal(settled,false);
    await page.keyboard.press('t');
    const firstAttempt = burst && responseFor(last);
    const finalResponse = burst ? responseFor(last,res=>res.status()!==429) : responseFor(last);
    await send(last);
    if(burst){
      const rejection=await firstAttempt;
      assert.equal(rejection.status(),429);
      assert.equal((await rejection.json()).code,'CLASSROOM_STAGE_MODEL_BUSY');
    }
    const outcome = await bound(Promise.race([
      waiting[lastIndex].promise.then(() => ({waiting:true})),
      finalResponse.then(response => ({status:response.status(),response})),
    ]),'last Enter either reserved or rejected while the gate is closed');
    assert.equal(settled,false);
    assert.equal(modelCalls.some(call => call.index !== 0),false);
    if(!outcome.waiting){
      note('last-rejected',{status:outcome.status,payload:await outcome.response.json(),settled});
      await observe(() => window.__continuation.bridge.some(row => row.type === 'stage-response' && row.status === 429));
      assert.fail('the last genuine submission was rejected while the old source was held');
    }
    note('release-source-after-student-post',{settled});
    release.resolve();
    const response = await finalResponse;
    const status = response.status();
    if(status !== 200)note('last-rejected',{status,payload:await response.json()});
    assert.equal(status,200,'the last genuine submission must receive a reply');
    const finalTransport=await bound(closed[lastIndex].promise,'new HTTP EOF');
    assert.equal(finalTransport.finished,true);
    assert.equal(finalTransport.status,200);
    const expectedPosts = mode === 'after-eof'?[old,last]:[old,middle,...reading.map((_,i)=>delayed+i),last];
    const hostEvents = await stageRequests();
    const requests = hostEvents.filter(row=>row.type==='stage-request');
    assert.equal(requests.length,expectedPosts.length);
    assert.equal(new Set(requests.map(row=>row.id)).size,expectedPosts.length);
    assert.ok(requests.every(row=>row.artifact===artifact && row.instance===instance));
    const lastRequest = requests.at(-1);
    const expected = requests.map((row,i)=>({tag:expectedPosts[i],bridge:`${instance}.${row.id}`,
      replaces:i ? requests[i-1].id : null}));
    assert.deepEqual(requests.map(row=>row.replaces),expected.map(row=>row.replaces));
    if(burst){
      // The rejected POST did not take a turn. Only the same last ID may
      // reconnect to the last admitted predecessor, without another Enter.
      for(let i=gaps;i>0;i--)expected.push({...expected.at(-1),replaces:requests[i].id});
      for(const {id} of requests.slice(1,-1)){
        assert.ok(hostEvents.some(row=>row.type==='stage-cancel' && row.id===id));
        assert.equal(await frame.evaluate(id=>window.__continuation.bridge.some(row=>row.id===id),id),false);
      }
      assert.ok(modelCalls.every(call=>call.index===0 || call.index===lastIndex));
    }
    assert.deepEqual(posts,expected);
    assert.deepEqual(arrivals,expected.map(({bridge,replaces})=>({bridge,replaces})));
    assert.equal(response.request().headers()['x-mentory-stage-discussion'],expected[lastIndex].bridge);
    assert.equal(response.request().headers()['x-mentory-stage-replaces'],expected[lastIndex].replaces);
    await observe(id => window.__continuation.bridge.some(row=>row.id===id && row.type==='stage-stream-end'),lastRequest.id);
    if(mode==='while-waiting'){
      const middleId=requests[1].id;
      // Transport finish and native cancellation can be observed in either order.
      note('superseded-host-close',{middleId,serverFinished:await bound(middleClosed.promise,'superseded middle HTTP closes')});
      assert.deepEqual(hostEvents.filter(row=>(row.id===middleId&&row.type==='stage-cancel')||row.id===lastRequest.id)
        .map(row=>[row.type,row.id]),[['stage-cancel',middleId],['stage-request',lastRequest.id]]);
      assert.equal(await frame.evaluate(id=>window.__continuation.bridge.some(row=>row.id===id),middleId),false,
        'No body or error from the superseded request may reach Stage');
    }
    const evidence = await frame.evaluate(() => window.__continuation);
    assert.deepEqual(evidence.keys.filter(key => key.key === 'Enter').map(key => key.value),expectedPosts);
    const received = evidence.bridge.filter(row=>row.id===lastRequest.id);
    assert.deepEqual(received.filter(row=>row.type!=='stage-stream-chunk').map(row=>row.type),
      ['stage-stream-start','stage-stream-end']);
    assert.ok(received.some(row=>row.type==='stage-stream-chunk') && received.every(row=>!row.error));
    const wire = finalTransport.wire;
    assert.equal(evidence.wire[lastRequest.id],wire,'the same final HTTP bytes reached the same Stage request');
    const stageEvents = sseEvents(wire);
    const done = stageEvents.at(-1);
    assert.equal(done?.type,'done');
    assert.equal(stageEvents.filter(event=>event.type==='done').length,1);
    assert.ok(!stageEvents.some(event=>['error','cue_user'].includes(event.type)));
    assert.equal(done.data.agentHadContent,true);
    assert.equal(done.data.teachingAgentFailedOrEmpty,false);
    assert.equal(done.data.sessionClosed,true);
    assert.equal(done.data.endReason,'lesson_complete');
    const finalCalls = modelCalls.filter(call => call.index === lastIndex);
    assert.ok(finalCalls.some(call => !call.director));
    assert.ok(finalCalls.every(call => call.tag === last && call.settled));
    assert.ok(mode !== 'while-waiting' || !modelCalls.some(call => call.index === 1));

    // Locate the native session card containing this exact student's question,
    // not a control from a previous or unrelated Q&A in the same drawer.
    const session = drawer.locator('div.rounded-xl').filter({has:stage.getByText(last,{exact:true})});
    const softClose = session.getByRole('button',{name:/^继续讨论(?:\s*\d+s)?$/});
    await softClose.waitFor({state:'visible'});
    await session.getByText(classroomStreamReply,{exact:true}).waitFor({state:'visible'});
    assert.equal(await session.getByText(interrupted,{exact:true}).count(),0);
    if(burst){
      assert.equal(finalCalls.filter(call=>!call.director).length,1);
      assert.deepEqual(evidence.plays,[]);
      // A slide may have lost its cue target while the discussion was open.
      if(mode==='double-gap')await stage.locator('#screen-element-code').evaluate(el=>el.removeAttribute('id'));
      await stage.getByRole('button',{name:/^结束(问答|讨论)$/}).first().click();
      await observe(()=>window.__continuation.plays.length || [...document.querySelectorAll('button')]
        .some(b=>b.getBoundingClientRect().width && (b.getAttribute('aria-label')||b.title||b.innerText)==='播放'));
      if(!await frame.evaluate(()=>window.__continuation.plays.length))
        await stage.getByRole('button',{name:'播放',exact:true}).click();
      await observe(()=>window.__continuation.plays.length);
      const [resume]=await frame.evaluate(()=>window.__continuation.plays);
      assert.equal(resume.src,stop.src);
      assert.ok(stop.time>.6 && Math.abs(resume.time-stop.time)<.25);
      assert.equal(await stage.locator('.mentory-return-point').count(),1);
      if(mode==='double-gap'){
        assert.equal(await stage.locator('#screen-element-code').count(),0);
        assert.equal(await stage.locator('[data-mentory-return]').count(),0);
      }
      await observe(time=>window.mentoryStage.timelineTime()>time+.25,stop.time);
      note('resumed-after-burst',{paused:stop.time,resumed:resume.time});
    }
    assert.deepEqual(errors,[]);
    const discussion = expected[lastIndex].bridge;
    note('native-terminal',{discussion,state:'soft-closing',control:'继续讨论',question:last,answer:classroomStreamReply});
    note('passed',{status,discussion,nativeDone:true});
  }catch(error){
    process.exitCode = 1;
    note('failure',{message:error.message,stack:error.stack});
    await page?.screenshot({path:path.join(proof,`continuation-${id}.png`),timeout:3000}).catch(() => {});
  }finally{
    const evidence = await frame?.evaluate(() => ({
      ...window.__continuation, drawer:document.querySelector('.mentory-chat-drawer')?.innerText,
    })).catch(() => undefined);
    note('browser-evidence',{posts,evidence});
    release.resolve();
    await browser?.close();
    await app?.close();
    AbortSignal.prototype.addEventListener = addAbortListener;
    await rm(root,{recursive:true,force:true});
    await writeFile(path.join(proof,`continuation-${id}.json`),
      JSON.stringify({id,events,posts,evidence},null,2)+'\n',{mode:0o600});
  }
}

await mkdir(proof,{recursive:true,mode:0o700});
for(const engine of ['chromium','firefox'])
  for(const mode of ['double-gap','before-admission','after-eof','while-waiting'])await run(engine,mode);
