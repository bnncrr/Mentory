import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {prepareClassroomArtifact,prepareClassroomManifest,validateClassroomArtifact} from '../server/classroom-artifact.mjs';
import {classroomForDisplay,slideCollision} from '../public/classroom-player/slide-layout.js';
import {classroomManifest} from './fixtures/classroom-native.mjs';

const sourceArtifact = () => classroomManifest({...scope,title:'两人讲解',
  agents:[{id:'teacher',role:'teacher',name:'赵老师'},{id:'peer',role:'companion',name:'小安'}],
  outlines:[{id:'outline',title:'起点',type:'slide'}],
  scenes:[{id:'slide',outlineId:'outline',type:'slide',title:'第一张',
    content:{type:'slide',canvas:{id:'canvas',viewportSize:1000,viewportRatio:.5625,elements:[
      {id:'text',type:'text',left:20,top:20,width:180,height:60,rotate:0,
        content:'<p style="font-size:40px;background:url(https://invalid.example/x)" onclick="bad()"><strong>例题</strong><img src="https://invalid.example/x"></p>'},
    ]}},actions:[
      {id:'s1',type:'speech',agentId:'teacher',text:'示范',audioId:'a'},
      {id:'s2',type:'speech',agentId:'peer',text:'试一试',audioId:'b'},
    ]}],
  audio:{a:{path:'audio/clip.wav',mimeType:'audio/wav'},b:{path:'audio/second.wav',mimeType:'audio/wav'}},
});
const strictArtifact = () => {
  const value=sourceArtifact();
  value.outlines=Array.from({length:4},(_,index)=>({id:'outline-'+index,title:'第 '+(index+1)+' 页',type:'slide'}));
  value.scenes=value.outlines.map((outline,index)=>({...sourceArtifact().scenes[0],id:'slide-'+index,outlineId:outline.id,title:outline.title,order:index,
    content:{...sourceArtifact().scenes[0].content,canvas:{...sourceArtifact().scenes[0].content.canvas,
      elements:[{...sourceArtifact().scenes[0].content.canvas.elements[0],id:'text-'+index}]}},
    actions:sourceArtifact().scenes[0].actions.map((action,actionIndex)=>({...action,id:'s-'+index+'-'+actionIndex}))}));
  return value;
};
function wave() {
  const wav=Buffer.alloc(44+1600);
  wav.write('RIFF',0);
  wav.writeUInt32LE(wav.length-8,4);
  wav.write('WAVEfmt ',8);
  wav.writeUInt32LE(16,16);
  wav.writeUInt16LE(1,20);
  wav.writeUInt16LE(1,22);
  wav.writeUInt32LE(8000,24);
  wav.writeUInt32LE(16000,28);
  wav.writeUInt16LE(2,32);
  wav.writeUInt16LE(16,34);
  wav.write('data',36);
  wav.writeUInt32LE(wav.length-44,40);
  return wav;
}
const scope = {courseId:'合成课-01',classroomId:'video-01'};

test('当前归档在读取音频前拦截重叠，布局投影不改原文件',async()=>{
  const archive=strictArtifact();
  const scene=archive.scenes[0], canvas=scene.content.canvas, [text]=canvas.elements;
  const formula={id:'line',type:'latex',left:text.left,top:text.top+text.height,width:180,height:60,rotate:0,latex:'x = 1'};
  const backdrop={id:'paper',type:'shape',left:0,top:0,width:220,height:180,rotate:0,
    path:'M 0 0 H 220 V 180 H 0 Z',viewBox:[220,180],fill:'#eef0ff'};
  canvas.elements.unshift(backdrop);
  canvas.elements.push(formula,{...text,id:'second-column',left:230});
  assert.equal(slideCollision(canvas),undefined);
  assert.equal(classroomForDisplay(archive),archive);
  formula.top-=25;
  scene.actions.unshift({id:'focus',type:'spotlight',elementId:formula.id});
  const readAudio=()=>assert.fail('候选坐标必须先于音频验证');
  const rejected={code:'CLASSROOM_SLIDE_OVERLAP',message:/第 1 页.*text-0 与 line/};
  await assert.rejects(prepareClassroomManifest(archive,{...scope,strict:true},readAudio),rejected);
  await assert.rejects(prepareClassroomManifest(archive,{...scope,strict:false},readAudio),rejected);
  const snapshot=structuredClone(archive);
  const arranged=classroomForDisplay(archive);
  const after=arranged.scenes[0];
  assert.deepEqual(archive,snapshot);
  assert.equal(after.actions,scene.actions);
  assert.equal(arranged.audio,archive.audio);
  assert.equal(arranged.scenes[1],archive.scenes[1]);
  assert.equal(after.content.canvas.elements[0],backdrop);
  assert.equal(after.content.canvas.elements[3],canvas.elements[3]);
  assert.equal(after.content.canvas.viewportRatio,canvas.viewportRatio);
  assert.equal(slideCollision(after.content.canvas),undefined);
  await prepareClassroomManifest(arranged,{...scope,strict:true},wave);

  canvas.elements.push({...text,id:'tall-first',height:440},{...text,id:'tall-second',height:440});
  const tall=classroomForDisplay(archive).scenes[0].content.canvas;
  assert.equal(tall.layoutScrollable,true);
  assert.ok(tall.viewportRatio>canvas.viewportRatio);
  assert.equal(tall.elements.length,canvas.elements.length);
  assert.equal(slideCollision(tall),undefined);
  const saved=await prepareClassroomManifest(classroomForDisplay(archive),{...scope,strict:true},wave);
  assert.equal(saved.manifest.scenes[0].content.canvas.layoutScrollable,undefined);
  assert.equal(classroomForDisplay(saved.manifest).scenes[0].content.canvas.layoutScrollable,true);
});

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(tmpdir()),'mentory-classroom-artifact-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const source=path.join(directory,'source'), filename=path.join(source,'classroom.json');
  const audio=path.join(source,'audio','clip.wav');
  await fs.mkdir(path.dirname(audio),{recursive:true});
  await fs.writeFile(audio,wave());
  await fs.writeFile(path.join(source,'audio','second.wav'),wave());
  const write = value=>fs.writeFile(filename,JSON.stringify(value));
  await write(sourceArtifact());
  return {directory,filename,write,audio};
}

test('课堂空间只消费协议字段，不硬编码夹具里的课程或课堂标题', async () => {
  const source = await fs.readFile(new URL('../public/video-stage.js', import.meta.url), 'utf8');
  for (const fixture of ['合成加权课堂', '第二版视频课堂', '加权平均课时']) {
    assert.equal(source.includes(fixture), false, `生产课堂空间不应包含夹具标题：${fixture}`);
  }
});

test('课堂契约验证场景、角色、动作、数量、WAV 和源文件路径', async t => {
  const {filename,write,audio,directory} = await fixture(t);
  const first = await prepareClassroomArtifact(filename,scope);
  assert.equal(first.durationSeconds,.2);
  assert.equal(first.manifest.scenes[0].actions[0].agentId,'teacher');
  assert.equal(first.manifest.scenes[0].actions[1].agentId,'peer');
  assert.equal(first.manifest.scenes[0].content.canvas.elements[0].content,'<p style="font-size:40px"><strong>例题</strong></p>');
  assert.equal(first.manifest.audio.a.path,'audio/clip.wav');
  const invalid = [
    ...[1,2,3].map(formatVersion=>value=>{value.formatVersion=formatVersion;}),
    value=>{value.courseId='另一门课';},
    value=>{value.lessonId='other-lesson';},
    value=>{value.agents=Array(13).fill(value.agents[0]);},
    value=>{value.scenes=Array(61).fill(value.scenes[0]);},
    value=>{value.scenes[0].actions=Array(251).fill(value.scenes[0].actions[0]);},
    value=>{value.scenes[0].actions[0].agentId='missing';},
    value=>{value.scenes[0].actions[0].audioId='missing';},
    value=>{value.scenes[0].content.canvas.elements[0].type='video';},
    ...['/tmp/clip.wav','../clip.wav','audio/../clip.wav','audio\\clip.wav','https://invalid.example/clip.wav','audio/clip.mp3']
      .map(location=>value=>{value.audio.a.path=location;}),
  ];
  for (const invalidate of invalid) {
    const value = sourceArtifact();
    invalidate(value);
    assert.throws(()=>validateClassroomArtifact(value,scope),{status:400});
  }
  assert.throws(()=>validateClassroomArtifact(sourceArtifact(),{...scope,classroomId:'../bad'}),{status:400});
  await fs.writeFile(audio,Buffer.from('not a wave'));
  await assert.rejects(prepareClassroomArtifact(filename,scope),/RIFF\/WAV/);
  await fs.unlink(audio);
  await assert.rejects(prepareClassroomArtifact(filename,scope),/缺少音频/);
  const linkTarget=path.join(directory,'outside.wav');
  await fs.writeFile(linkTarget,wave());
  await fs.symlink(linkTarget,audio);
  await assert.rejects(prepareClassroomArtifact(filename,scope),/路径不安全/);
  const jsonLink=path.join(directory,'linked.json');
  await fs.symlink(filename,jsonLink);
  await assert.rejects(prepareClassroomArtifact(jsonLink,scope),/路径不安全/);
  await write(sourceArtifact());
  await fs.rename(path.dirname(audio),path.join(directory,'source','old-audio'));
  await fs.mkdir(path.join(directory,'outside-audio'));
  await fs.writeFile(path.join(directory,'outside-audio','clip.wav'),wave());
  await fs.symlink(path.join(directory,'outside-audio'),path.dirname(audio));
  await assert.rejects(prepareClassroomArtifact(filename,scope),/路径不安全/);
});

test('strict 发布支持可变场景数，语音角色引用仍须成立', async t => {
  const {filename,write} = await fixture(t);
  assert.doesNotThrow(()=>validateClassroomArtifact(sourceArtifact(),{...scope,strict:true}));
  assert.doesNotThrow(()=>validateClassroomArtifact(strictArtifact(),{...scope,strict:true}));
  const five=strictArtifact();
  five.outlines.push({id:'outline-4',title:'第五页',type:'slide'});
  five.scenes.push({...five.scenes[0],id:'slide-4',outlineId:'outline-4',order:4});
  assert.doesNotThrow(()=>validateClassroomArtifact(five,{...scope,strict:true}));
  await write(strictArtifact());
  const prepared=await prepareClassroomArtifact(filename,{...scope,strict:true});
  assert.equal(prepared.manifest.scenes.length,4);
  assert.equal(prepared.manifest.agents.length,2);
  const oneRole=strictArtifact();
  oneRole.agents=[oneRole.agents[0]];
  oneRole.stage.agentIds=['teacher'];
  assert.throws(()=>validateClassroomArtifact(oneRole,{...scope,strict:true}),{status:400});
  for(const count of [1,9]){
    const artifact=strictArtifact();
    const first=artifact.scenes[0];
    artifact.outlines=Array.from({length:count},(_,i)=>({...artifact.outlines[0],id:'outline-'+i}));
    artifact.scenes=artifact.outlines.map((outline,i)=>({...first,id:'slide-'+i,outlineId:outline.id,order:i}));
    assert.equal(validateClassroomArtifact(artifact,{...scope,strict:true}).scenes.length,count);
  }
});
