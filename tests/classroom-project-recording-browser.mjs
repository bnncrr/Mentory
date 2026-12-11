import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
import {parseArgs,promisify} from 'node:util';
import {prepareClassroomManifest,readClassroomArchive} from '../server/classroom-artifact.mjs';
import {canRecordClassroomStage,recordClassroomStage} from '../server/classroom-cover.mjs';
import {exportClassroomMp4} from '../server/classroom-export.mjs';
import {createClassroomTtsModels} from '../server/classroom-tts-models.mjs';

const {values:{source,ffmpeg,'frames-only':framesOnly,'native-revision':nativeRevision}}=parseArgs({options:{
  source:{type:'string'},ffmpeg:{type:'string'},'frames-only':{type:'boolean'},'native-revision':{type:'string'},
}});
assert.ok(source && (framesOnly || ffmpeg));
assert.ok(!nativeRevision || framesOnly);
const statePath=path.join(source,'state.json');
const originalState=await fs.readFile(statePath);
const room=Object.values(JSON.parse(originalState).videoClassrooms.rooms)
  .find(room=>room.artifact?.sceneKinds?.includes('pbl'));
assert.ok(room,'源工作区需要已发布的独立项目视频。');
const metadata=room.artifact;
const query=new URLSearchParams({artifactId:metadata.artifactId,version:metadata.version});
const open=()=>readClassroomArchive(source,room,query,room.id);
const original={...await open(),artifactId:metadata.artifactId};
const scene=original.manifest.scenes.find(scene=>scene.type==='pbl');
const project=scene.content.project;
const brief=[
  project.title,project.drivingQuestion,project.brief,project.deliverable,
  ...project.roles.flatMap(role=>[role.name,role.mission]),
  ...project.milestones.flatMap(milestone=>[milestone.title,milestone.deliverable,...milestone.checklist]),
  ...project.resources.flatMap(resource=>[resource.name,resource.url]),
].filter(Boolean);
let archive=original;
if(nativeRevision){
  const bytes=await fs.readFile(nativeRevision);
  archive=await prepareClassroomManifest(JSON.parse(bytes),
    {courseId:room.courseId,classroomId:room.id,strict:true},
    (_asset,name)=>original.files.get(name));
  assert.deepEqual(archive.bytes,bytes);
  assert.deepEqual(archive.manifest.audio,original.manifest.audio);
}
const expected=archive.manifest.scenes.flatMap((scene,page)=>scene.actions.filter(action=>action.type==='speech').map(action=>{
  const agent=archive.manifest.agents.find(agent=>agent.id===(action.agentId??action.params?.agentId));
  return {page,caption:agent.name+'：'+action.text};
}));
const hash=value=>createHash('sha256').update(value).digest('hex');
const out=await fs.mkdtemp(path.resolve('test-results','native-project-recording-'));
const evidence={artifactId:archive.artifactId,format:archive.manifest.formatVersion,
  frameCount:expected.length,frames:[],requests:[],errors:[]};
const previewOrigin='https://mentory-classroom-preview.invalid';
process.env.PLAYWRIGHT_BROWSERS_PATH ||= path.resolve('.tools/browsers');
const {firefox}=createRequire(import.meta.url)('../.tools/node_modules/playwright');
const browserType={async launch(options){
  const browser=await firefox.launch({timeout:options.timeout});
  evidence.browser=browser.version();
  const newPage=browser.newPage.bind(browser);
  browser.newPage=async options=>{
    const page=await newPage(options);
    page.on('request',request=>{
      const url=new URL(request.url());
      if(url.origin!==previewOrigin || url.pathname.startsWith('/api/'))evidence.requests.push(request.url());
    });
    page.on('pageerror',error=>evidence.errors.push(error.message));
    const screenshot=page.screenshot.bind(page);
    page.screenshot=async options=>{
      const frame=page.frames().find(frame=>new URL(frame.url()).pathname==='/classroom-player/stage.html');
      assert.ok(frame,'MP4 capture uses the native Stage');
      const observation=await frame.evaluate(({sceneId,brief})=>{
        const result={
          page:[...document.querySelectorAll('[data-testid=scene-item]')].findIndex(item=>item.getAttribute('aria-current')==='step'),
          caption:document.getElementById('mentory-recorded-caption')?.textContent,
        };
        const wrapper=document.querySelector('[data-recorded-project='+JSON.stringify(sceneId)+']');
        if(!wrapper)return result;
        const article=wrapper.querySelector('[data-testid=pbl]');
        const panel=article.parentElement;
        const clip=panel.getBoundingClientRect();
        const caption=document.getElementById('mentory-recorded-caption').getBoundingClientRect();
        const wanted=new Set(brief);
        const walker=document.createTreeWalker(article,NodeFilter.SHOW_TEXT);
        const visible=new Set();
        while(walker.nextNode()){
          const node=walker.currentNode;
          const text=node.textContent.trim();
          if(!wanted.has(text))continue;
          const range=document.createRange();
          range.selectNodeContents(node);
          const boxes=[...range.getClientRects()].filter(rect=>rect.width>0 && rect.height>0);
          if(boxes.length && boxes.every(rect=>rect.top>=clip.top-.5 && rect.bottom<=Math.min(clip.bottom,caption.top)+.5 &&
            rect.left>=clip.left-.5 && rect.right<=clip.right+.5))visible.add(text);
        }
        return {...result,project:{top:panel.scrollTop,limit:panel.scrollHeight-panel.clientHeight,height:panel.clientHeight,
          overlap:clip.bottom>caption.top,visible:[...visible],inert:wrapper.inert}};
      },{sceneId:scene.id,brief});
      const index=evidence.frames.length;
      assert.deepEqual({page:observation.page,caption:observation.caption},expected[index]);
      const bytes=await screenshot(options);
      if(observation.project)await fs.writeFile(path.join(out,'project-frame-'+index+'.jpg'),bytes);
      evidence.frames.push(observation);
      return bytes;
    };
    return page;
  };
  return browser;
}};

console.log(out);
try{
  assert.equal(archive.manifest.formatVersion,nativeRevision?3:2);
  assert.equal(expected.length,31);
  assert.ok(canRecordClassroomStage(archive.manifest));
  if(framesOnly){
    await recordClassroomStage(archive,out,AbortSignal.timeout(125000),{browserType});
  }else{
    process.env.MENTORY_FFMPEG=ffmpeg;
    const dataDir=path.join(out,'workspace');
    const relative=path.dirname(path.join('courses',room.courseId,metadata.artifactPath));
    await fs.mkdir(path.dirname(path.join(dataDir,relative)),{recursive:true});
    await fs.cp(path.join(source,relative),path.join(dataDir,relative),{recursive:true});
    const models=createClassroomTtsModels({dataDir});
    const movie=await exportClassroomMp4(dataDir,room,metadata,undefined,{browserType,
      getKokoro:()=>models.pinKokoro(),edgeExecutable:path.join(out,'edge-unavailable')});
    const filename=path.join(out,'project.mp4');
    await fs.writeFile(filename,movie);
    const {stderr}=await promisify(execFile)(ffmpeg,['-nostdin','-hide_banner','-i',filename,'-map','0:v','-map','0:a','-f','null','-']);
    const streams=stderr.split('\n').filter(line=>/Duration:|Stream #0:[01]\[.*(?:h264|aac)/.test(line));
    assert.equal(streams.length,3);
    evidence.movie={sha256:hash(movie),bytes:movie.length,streams,fullDecode:true};
  }
  assert.equal(evidence.frames.length,expected.length);
  const recorded=evidence.frames.flatMap(frame=>frame.project?[frame.project]:[]);
  assert.equal(recorded.length,7);
  assert.equal(recorded[0].top,0);
  assert.equal(recorded.at(-1).top,recorded.at(-1).limit);
  for(const [index,frame] of recorded.entries()){
    assert.ok(frame.inert && !frame.overlap);
    if(index)assert.ok(frame.top-recorded[index-1].top<=frame.height-64);
  }
  const visible=new Set(recorded.flatMap(frame=>frame.visible));
  assert.deepEqual(brief.filter(text=>!visible.has(text)),[]);
  assert.deepEqual(evidence.requests,[]);
  assert.deepEqual(evidence.errors,[]);
  evidence.visibleFields=visible.size;
  if(nativeRevision){
    const recordedScene=archive.manifest.scenes.find(scene=>scene.type==='pbl');
    const singleFrame={...recordedScene,actions:[recordedScene.actions.find(action=>action.type==='speech')]};
    await assert.rejects(recordClassroomStage({...archive,manifest:{...archive.manifest,scenes:[singleFrame]}},out,
      AbortSignal.timeout(25000),{browserType:{launch:options=>firefox.launch({timeout:options.timeout})}}),
    /Project briefing does not fit in the available recording frames/);
    evidence.insufficientFramesRejected=true;
  }
  evidence.ok=true;
}finally{
  assert.deepEqual(await fs.readFile(statePath),originalState);
  const after=await open();
  assert.deepEqual(after.bytes,original.bytes);
  assert.deepEqual([...after.files],[...original.files]);
  evidence.sourceHashesVerified=original.files.size+2;
  await fs.writeFile(path.join(out,'evidence.json'),JSON.stringify(evidence,null,2));
}
