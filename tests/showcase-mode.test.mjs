import assert from 'node:assert/strict';
import test from 'node:test';

test('展厅只向静态清单和已批准资源发送请求',async t=>{
  const origin='https://showcase.example.test';
  const manifest='/showcase-data/index.json';
  const state='/showcase-data/json/state.json';
  const directory='/showcase-data/json/catalog.json';
  const image='/showcase-data/media/'+'a'.repeat(64)+'.png';
  const calls=[];
  const entries=Array.from({length:65},(_,index)=>({
    name:'讲义 '+index+'.pdf',path:'章节/讲义 '+index+'.pdf',folder:'章节',sourcePaths:['原稿/推导'],
  }));
  t.mock.method(globalThis,'fetch',async (url,{method='GET'}={})=>{
    calls.push({url,method});
    if(url===manifest)return Response.json({
      routes:{'/api/state?summary=1':state,'/api/materials/page?courseId=math&id=pdf&page=2':state},
      directories:{'/api/courses/math/library-directory':directory},
      media:{'/files/proof.png':image},
    });
    if(url===directory)return Response.json({revision:'printed',folders:[{path:'章节',name:'章节',count:65}],files:entries});
    if(url===state || url===image)return method==='HEAD'?new Response(null):Response.json({ok:true});
    throw Error('请求超出静态资源范围');
  });
  const oldDocument=globalThis.document,oldLocation=globalThis.location;
  globalThis.document={querySelector:()=>({content:manifest})};
  globalThis.location={href:origin+'/',origin};
  t.after(()=>{globalThis.document=oldDocument;globalThis.location=oldLocation;});

  const {workspaceFetch}=await import('../public/workspace-context.js');
  const {showcaseMedia}=await import('../public/showcase-mode.js');
  for(const method of ['POST','PUT','PATCH','DELETE']){
    assert.equal((await workspaceFetch('/api/state',{method})).status,405);
  }
  assert.equal((await workspaceFetch(new Request(origin+'/api/state',{method:'POST'}))).status,405);
  const protectedFile='/showcase-source/'+'a'.repeat(64);
  const protectedResponse=await workspaceFetch(protectedFile);
  assert.equal(protectedResponse.status,451);
  assert.equal((await protectedResponse.json()).code,'SHOWCASE_SOURCE_WITHHELD');
  assert.equal(await (await workspaceFetch(protectedFile,{method:'HEAD'})).text(),'');
  assert.deepEqual(calls,[]);
  assert.equal((await workspaceFetch(origin.replace('showcase','foreign')+'/api/state')).status,404);
  assert.equal((await workspaceFetch('/api/events')).status,404);
  assert.equal((await workspaceFetch('/api/settings/test')).status,404);
  assert.equal((await workspaceFetch('/api/materials/page?courseId=other&id=pdf&page=2')).status,404);
  assert.deepEqual(await (await workspaceFetch('/api/materials/page?page=2&id=pdf&courseId=math')).json(),{ok:true});
  const head=await workspaceFetch('/api/state?summary=1',{method:'HEAD'});
  assert.equal(head.status,200);
  assert.equal(await head.text(),'');
  assert.equal(showcaseMedia('/files/proof.png#figure'),image+'#figure');
  assert.equal(showcaseMedia('/files/private.png'),'');
  assert.deepEqual(await (await workspaceFetch(image)).json(),{ok:true});
  const folder=await (await workspaceFetch('/api/courses/math/library-directory?path=章节/已移除')).json();
  assert.equal(folder.path,'章节');
  assert.equal(folder.total,65);
  assert.equal(folder.files.length,60);
  assert.equal(folder.more,true);
  const search=await (await workspaceFetch('/api/courses/math/library-directory?query=推导&offset=60')).json();
  assert.equal(search.total,65);
  assert.equal(search.files.length,5);
  assert.equal(search.more,false);
  assert.ok(calls.every(call=>call.url.startsWith('/showcase-data/')));
});
