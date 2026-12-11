import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {mkdtemp, open, readFile, readdir, rm} from 'node:fs/promises';
import http from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server/app.mjs';

async function hash(filename) {
  const digest=createHash('sha256');
  for await(const chunk of createReadStream(filename))digest.update(chunk);
  return digest.digest('hex');
}

test('64 MiB 二进制附件直传验摘要、取消清理、去重与模型元数据',{timeout:45000},async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'mentory-stream-'));
  const dataDir=path.join(dir,'data');
  const wires=[];
  const sink=http.createServer(async(req,res)=>{
    if(!req.url.split('?')[0].endsWith('/messages'))return res.end('{}');
    let raw='';
    for await(const chunk of req)raw+=chunk;
    wires.push(JSON.parse(raw));
    res.writeHead(401,{'content-type':'application/json'});
    res.end(JSON.stringify({error:{type:'authentication_error',message:'synthetic wire probe'}}));
  });
  let app;
  t.after(async()=>{
    await app?.close();
    sink.closeAllConnections();
    await new Promise(resolve=>sink.close(resolve));
    await rm(dir,{recursive:true,force:true});
  });
  await new Promise(resolve=>sink.listen(0,'127.0.0.1',resolve));
  app=await createApp({port:0,previousPort:0,dataDir,keyFile:'',mock:false});
  const base=await app.listen();
  const api=async(route,body,status=200)=>{
    const response=await fetch(base+route,{method:body===undefined?'GET':'POST',headers:{'content-type':'application/json'},
      body:body===undefined?undefined:JSON.stringify(body)});
    const value=await response.json();
    assert.equal(response.status,status,JSON.stringify(value));
    return value;
  };
  await api('/api/settings',{id:'new',protocol:'anthropic-messages',baseUrl:'http://127.0.0.1:'+sink.address().port,model:'local-wire'});
  const size=64*1024**2;
  const source=path.join(dir,'synthetic.zip');
  const block=Buffer.alloc(256*1024,0x71);
  const handle=await open(source,'wx');
  try {
    for(let written=0;written<size;written+=block.length)await handle.writeFile(block);
  } finally {await handle.close();}
  const expected=await hash(source);
  const batchId=randomUUID();
  const material={id:randomUUID(),name:'隔离样本.zip',size,sha256:null};
  const marker='EXTRACTED-CONTENT-MUST-STAY-LOCAL';
  const bytes=Buffer.from(marker);
  const plain={id:randomUUID(),name:'小附件.txt',size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  const image={id:randomUUID(),name:'图.png',size,sha256:null};
  const blocked={...plain,id:randomUUID(),name:'secrets.json'};
  const batchInput={id:batchId,workspaceId:app.store.getWorkspace().id,courseId:null,teacherId:'advisor',attach:true,contact:'advisor',
    streaming:true,items:[material,plain,image,blocked]};
  const created=await api('/api/upload/batches',batchInput,201);
  assert.equal(created.items[2].status,'skipped');
  const upload=async(item,body,options={})=>fetch(base+'/api/upload?'+new URLSearchParams({batchId,itemId:item.id,name:item.name}),
    {method:'POST',headers:{'content-type':'application/octet-stream'},body,duplex:'half',...options});
  const advisorDir=path.join(dataDir,'headteacher');
  const noStage=async()=>assert.ok((await readdir(dataDir)).every(n=>!n.startsWith('.upload-')));
  assert.equal((await upload(blocked,bytes)).status,400);
  assert.equal((await upload(material,Buffer.alloc(16))).status,409);
  const interrupted=http.request(base+'/api/upload?'+new URLSearchParams({batchId,itemId:material.id,name:material.name}),
    {method:'POST',headers:{'content-type':'application/octet-stream','content-length':size}});
  const disconnected=new Promise(resolve=>interrupted.once('close',resolve));
  interrupted.on('error',()=>{});
  interrupted.write(block);
  for(let attempt=0;attempt<100;attempt++){
    if((await readdir(dataDir)).some(n=>n.startsWith('.upload-')))break;
    await delay(10);
  }
  assert.ok((await readdir(dataDir)).some(n=>n.startsWith('.upload-')));
  interrupted.destroy();
  await disconnected;
  for(let attempt=0;attempt<100&&(await readdir(dataDir)).some(n=>n.startsWith('.upload-'));attempt++)await delay(10);
  await noStage();
  assert.equal(app.store.getMaterialUploadBatch(batchId).items[0].sha256,null);
  async function submit() {
    const response=await upload(material,createReadStream(source));
    assert.equal(response.status,200);
    return response.json();
  }
  const [receipt,repeat]=await Promise.all([submit(),submit()]);
  assert.deepEqual(repeat,receipt);
  assert.equal(receipt.sha256,expected);
  assert.equal(app.store.getMaterialUploadBatch(batchId).items[0].sha256,expected);
  assert.equal((await api('/api/upload/batches',batchInput,201)).items[0].receipt.id,receipt.id);
  let files=app.store.getAdvisorFiles();
  assert.equal(files.length,1);
  assert.deepEqual(await readdir(path.join(advisorDir,'originals')),[path.basename(files[0].path)]);
  assert.equal(await hash(files[0].path),expected);
  await noStage();
  const textResponse=await upload(plain,bytes);
  assert.equal(textResponse.status,200);
  const textFile=await textResponse.json();
  files=app.store.getAdvisorFiles();
  assert.equal(Object.hasOwn(files[1],'text'),false);
  assert.match(await readFile(files[1].textPath,'utf8'),new RegExp(marker));
  const send=await api('/api/messages',{teacherId:'advisor',text:'附件通信检验',
    attachments:[receipt.id,textFile.id]});
  for(let attempt=0;attempt<300&&!wires.length;attempt++)await delay(25);
  assert.equal(wires.length,1);
  const wire=JSON.stringify(wires[0]);
  const lines=wires[0].messages.flatMap(message=>message.content)
    .flatMap(item=>(typeof item==='string'?item:item?.text??'').split('\n'));
  for(const file of files){
    assert.equal(wire.split(file.name).length-1,2,'文件名和路径只出现于同一元数据行');
    const line=`附件 ${JSON.stringify(file.name)} · ${file.size} 字节 · 只读使用的本机副本路径 ${JSON.stringify(file.path)} · 附件编号 ${file.id}`;
    assert.ok(lines.includes(line),wire.slice(Math.max(0,wire.indexOf(file.name)-90),wire.indexOf(file.name)+280));
  }
  assert.ok(!wire.includes(marker));
  const saved=app.store.getMessage('advisor',send.message.id);
  assert.equal(saved.attachments.length,2);
  assert.ok(saved.attachments.every(file=>file.path && !Object.hasOwn(file,'text')));
  assert.equal(JSON.stringify(saved).includes(marker),false);
  const download=await fetch(base+'/api/teachers/advisor/messages/'+saved.id+'/attachments/0',{headers:{range:'bytes=0-15'}});
  assert.equal(download.status,206);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()),block.subarray(0,16));
  const original=base+'/api/teachers/advisor/messages/'+saved.id+'/attachments/1';
  const suffix=await fetch(original,{headers:{range:'bytes=-7'}});
  assert.equal(suffix.status,206);
  assert.equal(await suffix.text(),marker.slice(-7));
  const outside=await fetch(original,{headers:{range:'bytes=500-'}});
  assert.equal(outside.status,416);
  assert.equal(outside.headers.get('Content-Range'),'bytes */'+bytes.length);
  assert.equal(await (await fetch(original)).text(),marker);
});
