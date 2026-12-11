import test from 'node:test';
import assert from 'node:assert/strict';
import {classroomForDisplay,orphanSlideArrows,slideOverflow} from '../public/classroom-player/slide-layout.js';
import {assertSlideLayout,validateClassroomArtifact} from '../server/classroom-artifact.mjs';
import {archiveNativeClassroomDraft} from '../server/classroom-editor.mjs';
import {nativeManifest} from './fixtures/classroom-native.mjs';

const scope={courseId:'course',classroomId:'room',strict:true};
const arrow={id:'mark',type:'shape',left:300,top:120,width:100,height:40,rotate:0,
  fill:'none',stroke:'#663399',strokeWidth:3,viewBox:[100,40],path:'M 0 20 L 80 20 M 70 10 L 80 20 L 70 30'};
const target={id:'target',type:'text',left:410,top:120,width:80,height:50,rotate:0,content:'目标'};

test('发布拒绝孤立的箭头和越界元素，读取修正版不写原归档',()=>{
  const canvas={viewportSize:1000,viewportRatio:.5625,elements:[arrow]};
  assert.deepEqual(orphanSlideArrows(canvas),['mark']);
  assert.throws(()=>assertSlideLayout(canvas,1),{code:'CLASSROOM_SLIDE_ORPHAN_ARROW'});
  assert.doesNotThrow(()=>assertSlideLayout({...canvas,elements:[arrow,target]},1));
  assert.deepEqual(orphanSlideArrows({...canvas,elements:[arrow,{...target,left:50,width:900}]}),['mark']);
  const outside={...target,left:980};
  assert.equal(slideOverflow({...canvas,elements:[outside]}),'target');
  assert.throws(()=>assertSlideLayout({...canvas,elements:[outside]},1),{code:'CLASSROOM_SLIDE_OVERFLOW'});
  const archived={formatVersion:4,scenes:[{type:'slide',content:{canvas},actions:[]}]};
  const original=structuredClone(archived);
  classroomForDisplay(archived);
  assert.deepEqual(archived,original);
});

test('原生画布编辑保留 WAV 归属，拒绝无对应语音的讲稿改写',()=>{
  const base=validateClassroomArtifact(nativeManifest(scope),scope);
  const draft={scenes:structuredClone(base.scenes)};
  for(const scene of draft.scenes)for(const action of scene.actions)
    if(action.type==='speech')action.audioId=scene.id+'/'+action.id;
  draft.scenes[0].content.canvas.elements.find(e=>e.id==='title').content='更新后的标题文字';
  draft.scenes[0].content.canvas.elements.push(...Array.from({length:201},(_,index)=>({
    id:'decoration-'+index,type:'shape',left:index%40*4,top:300+Math.floor(index/40)*4,
    width:2,height:2,rotate:0,fill:'#4F5BC9',viewBox:[2,2],path:'M0 0H2V2H0Z',
  })));
  draft.scenes[0].title='画布修订';
  const edited=validateClassroomArtifact(archiveNativeClassroomDraft(base,draft),scope);
  assert.equal(edited.scenes[0].title,'画布修订');
  assert.notEqual(base.scenes[0].title,edited.scenes[0].title);
  assert.deepEqual(edited.audio,base.audio);
  assert.equal(edited.scenes[0].content.canvas.elements.length,base.scenes[0].content.canvas.elements.length+201);
  draft.scenes[0].actions.find(action=>action.type==='speech').text='与原有语音不匹配';
  assert.throws(()=>archiveNativeClassroomDraft(base,draft),{code:'CLASSROOM_EDIT_INVALID'});
});
