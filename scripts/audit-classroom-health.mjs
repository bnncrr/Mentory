#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {classroomSceneKinds,prepareClassroomArtifact} from '../server/classroom-artifact.mjs';

async function artifactFromWorkspace(args) {
  if(!args.workspace || !args.course || !args.video)
    throw Error('需要 --artifact <classroom.json>，或 --workspace <dataDir> --course <id> --video <id>。');
  const state=JSON.parse(await fs.readFile(path.join(args.workspace,'state.json'),'utf8'));
  const room=Object.hasOwn(state.videoClassrooms?.rooms??{},args.video) && state.videoClassrooms.rooms[args.video];
  if(room?.courseId!==args.course || !room.artifact)throw Error('找不到这个视频课堂的归档。');
  return path.join(args.workspace,'courses',room.courseId,room.artifact.artifactPath);
}

function wavInfo(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length<44 || bytes.toString('ascii',0,4)!=='RIFF' || bytes.toString('ascii',8,12)!=='WAVE')
    throw Error('不是有效的 RIFF/WAVE 文件。');
  let offset=12, format=null, data=null;
  while(offset+8<=bytes.length){
    const id=bytes.toString('ascii',offset,offset+4), size=bytes.readUInt32LE(offset+4);
    if(id==='fmt '&&size>=16) format={channels:bytes.readUInt16LE(offset+10),rate:bytes.readUInt32LE(offset+12),bits:bytes.readUInt16LE(offset+22)};
    if(id==='data') data={offset:offset+8,size};
    offset+=8+size+(size%2);
  }
  if(!format||!data) throw Error('WAV 缺少 fmt 或 data 块。');
  return {...format,durationSeconds:data.size/(format.rate*format.channels*(format.bits/8))};
}

export async function auditClassroomArtifact(file,{strict=true}={}) {
  const raw=JSON.parse(await fs.readFile(file,'utf8'));
  const prepared=await prepareClassroomArtifact(file,{courseId:raw.courseId,classroomId:raw.classroomId,strict});
  const manifest=prepared.manifest;
  const issues=[];
  const warnings=[];
  const colors=new Set();
  let speech=0;
  const roles={teacher:0,companion:0,guest:0};
  const agentRoles=new Map(manifest.agents.map(agent=>[agent.id,agent.role]));
  const scenes=[];
  for(const [index,scene] of manifest.scenes.entries()){
    const canvas=scene.content.canvas;
    const elements=canvas?.elements ?? [];
    let overflow=0;
    for(const element of elements){
      if(typeof element.left!=='number'||typeof element.top!=='number'||typeof element.width!=='number'||typeof element.height!=='number') continue;
      if(element.left<0||element.top<0||element.left+element.width>canvas.viewportSize+1||element.top+element.height>canvas.viewportSize*canvas.viewportRatio+1) overflow++;
      if(typeof element.color==='string') colors.add(element.color.toLowerCase());
      if(typeof element.fill==='string') colors.add(element.fill.toLowerCase());
      for(const match of String(element.content||'').matchAll(/#[0-9a-f]{6}\b/gi)) colors.add(match[0].toLowerCase());
    }
    if(overflow) issues.push(`第 ${index+1} 页有 ${overflow} 个元素超出画布。`);
    const sceneSpeech=scene.actions.filter(action=>action.type==='speech');
    speech+=sceneSpeech.length;
    const spokenRoles=sceneSpeech.map(action=>agentRoles.get(action.agentId??action.params?.agentId));
    for(const role of spokenRoles)roles[role]++;
    scenes.push({page:index+1,title:scene.title,type:scene.type,...(canvas && {elements:elements.length}),speech:sceneSpeech.length});
  }
  if(!speech) issues.push('课堂没有任何语音。');
  const legacyPalette=[...colors].filter(color=>['#eef5f6','#142f45','#00685f','#202d40','#27519b','#3565b4','#cfd8e8','#d7deeb','#e6eefc','#455674'].includes(color));
  if(legacyPalette.length) warnings.push(`仍有旧配色：${legacyPalette.join(',')}`);
  const sceneKinds=Object.fromEntries(classroomSceneKinds(manifest).map(kind=>[kind,scenes.filter(scene=>scene.type===kind).length]));
  return {ok:issues.length===0,file,artifactId:prepared.artifactId,formatVersion:manifest.formatVersion,
    sceneCount:scenes.length,slides:sceneKinds.slide ?? 0,sceneKinds,agents:manifest.agents,speech,roles,
    durationSeconds:Math.round(prepared.durationSeconds*10)/10,audioFiles:Object.keys(manifest.audio).length,
    audioBytes:[...prepared.files.values()].reduce((sum,bytes)=>sum+bytes.length,0),scenes,colors:[...colors],issues,warnings};
}

if(process.argv[1] && path.resolve(process.argv[1])===import.meta.filename) {
  const args=parseArgs({options:{
    artifact:{type:'string'},workspace:{type:'string'},course:{type:'string'},
    video:{type:'string'},json:{type:'boolean',default:false},
    strict:{type:'boolean',default:true},
  }}).values;
  const file=args.artifact ? path.resolve(args.artifact) : await artifactFromWorkspace(args);
  const report=await auditClassroomArtifact(file,{strict:args.strict});
  if(args.json) console.log(JSON.stringify(report,null,2));
  else {
    console.log(`视频课堂健康检查：${report.ok?'通过':'失败'}`);
    console.log(`${report.sceneCount} 个场景 · ${report.speech} 段语音 · ${report.durationSeconds}s · ${report.audioFiles} 个 WAV`);
    for(const scene of report.scenes) console.log(`  第 ${scene.page} 页 ${scene.title}（${scene.type}）：${scene.elements===undefined?'':scene.elements+' 个元素，'}${scene.speech} 段语音`);
    if(report.warnings.length) console.log('提示：'+report.warnings.join('；'));
    if(report.issues.length) console.log('问题：\n- '+report.issues.join('\n- '));
  }
  if(!report.ok) process.exitCode=1;
}
