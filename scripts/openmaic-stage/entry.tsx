import 'fake-indexeddb/auto';
import {Component,useEffect} from 'react';
import {createRoot} from 'react-dom/client';
import {POST as updatePblTask} from '@/app/api/pbl/v2/task/update/route';
import {Stage} from '@/components/stage';
import {I18nProvider} from '@/lib/hooks/use-i18n';
import {ThemeProvider} from '@/lib/hooks/use-theme';
import {MediaStageProvider} from '@/lib/contexts/media-stage-context';
import {PblActivityProvider} from '@/components/scene-renderers/pbl/v3/activity-provider';
import {useStageStore} from '@/lib/store';
import type {Scene,Stage as StageDocument} from '@/lib/types/stage';
import type {PBLProjectV2} from '@/lib/pbl/v2/types';
import {canJumpWithinReconstructablePrefix} from '@/lib/playback/action-navigation';
import {useCanvasStore} from '@/lib/store/canvas';
import {applyGeneratedAgentsToRegistry} from '@/lib/orchestration/registry/store';
import {useSettingsStore} from '@/lib/store/settings';
import {toast,Toaster} from 'sonner';
import teacherAvatar from '@/public/avatars/instructor.png';
import companionAvatar from '@/public/avatars/curious.png';
import guestAvatar from '@/public/avatars/assist.png';
import zh from '@/lib/i18n/locales/zh-CN.json';
import {stageClassroomAgents} from '../../public/classroom-player/archive-edit.js';
import {parkStageEditors} from 'mentory:save.tsx';

class StageBoundary extends Component {
  state={failed:false};
  static getDerivedStateFromError(){return {failed:true};}
  componentDidCatch(error){console.error('OpenMAIC Stage:',error);window.mentoryStage.post('classroom-player-failed');}
  render(){return this.state.failed?null:this.props.children;}
}

function Classroom({id}) {
  useEffect(()=>{
    window.mentoryStage.loaded();
    let defaultHeight=150, wasNarrow;
    const root=document.querySelector('#openmaic-stage');
    function sizeDock(){
      const narrow=innerWidth<600, compact=innerWidth<460;
      root.toggleAttribute('data-stage-narrow',narrow);
      root.toggleAttribute('data-stage-compact',compact);
      if(narrow&&!wasNarrow)useSettingsStore.setState({sidebarCollapsed:true,chatAreaCollapsed:true});
      wasNarrow=narrow;
      const {sidebarCollapsed,sidebarWidth,dockHeight}=useSettingsStore.getState();
      if(dockHeight!==defaultHeight)return;
      // Leave room for the Stage header, seek bar and canvas padding.
      const slideWidth=innerWidth-(sidebarCollapsed?36:sidebarWidth)-16;
      defaultHeight=compact?186:innerWidth>=800 && innerHeight>=168+112+slideWidth*9/16?168:150;
      if(dockHeight!==defaultHeight)useSettingsStore.setState({dockHeight:defaultHeight});
    }
    sizeDock();
    window.addEventListener('resize',sizeDock);
    return ()=>window.removeEventListener('resize',sizeDock);
  },[]);
  return <Stage classroomId={id}/>;
}

window.mentoryUpdatePblTask=updatePblTask;

function projectRuntime(project:PBLProjectV2){
  const {uiPhase,status,proficiency,updatedAt,milestones,threads,submissions,evaluations,engagementEvents,
    runtimeEvents,runtimeResetEpoch,proficiencyAssessment,pendingHandover,pendingTaskCompletion,pendingOpenTaskPriorQuizResults}=project;
  return {uiPhase,status,proficiency,updatedAt,threads,submissions,evaluations,engagementEvents,runtimeEvents,
    runtimeResetEpoch,proficiencyAssessment,pendingHandover,pendingTaskCompletion,pendingOpenTaskPriorQuizResults,
    milestones:milestones.map(({id,status,internalAssessment,microtasks})=>({id,status,internalAssessment,
      microtasks:microtasks.map(({id,status,internalAssessment,completionReason,engagement})=>({id,status,internalAssessment,completionReason,engagement})),
    }))};
}

type DocumentProjection={stage:StageDocument;scenes:Scene[];currentSceneId:string|null};
type PlaybackPosition={sceneId:string;stop?:unknown;completed:boolean};
type ProjectionProps={stage:StageDocument;scenes:Scene[];sceneId?:string;editable:boolean;
  settings:object;projectProgress?:Record<string,{project:PBLProjectV2}>};
const projectOf=(scene:Scene)=>scene.content.type==='pbl'?scene.content.projectV2:undefined;

window.mentoryMountStage=({stage,scenes,sceneId,editable,settings,projectProgress}:ProjectionProps)=>{
  const bridge=window.mentoryStage;
  bridge.preparePlayback(canJumpWithinReconstructablePrefix);
  stage.generatedAgentConfigs=stageClassroomAgents(stage.generatedAgentConfigs??[]).map((agent,index)=>({...agent,
    color:'#6745aa',avatar:agent.role==='teacher'?teacherAvatar:agent.role==='assistant'?guestAvatar:index===1?companionAvatar:guestAvatar}));
  applyGeneratedAgentsToRegistry(stage.id,stage.generatedAgentConfigs);
  useSettingsStore.setState({selectedAgentIds:stage.agentIds,...settings});
  const publishedScenes=scenes;
  const publishedProjects=new Map(scenes.flatMap(scene=>projectOf(scene)?[[scene.id,scene.content] as const]:[]));
  if(projectProgress)scenes=scenes.map(scene=>{
    const progress=projectProgress[scene.id];
    return progress && scene.content.type==='pbl' && publishedProjects.has(scene.id)?{...scene,content:{...scene.content,projectV2:progress.project}}:scene;
  });
  useStageStore.setState({stage,scenes,currentSceneId:sceneId || scenes[0].id,isOwner:editable,
    readOnly:!editable,generationComplete:true});
  const root=createRoot(document.querySelector('#openmaic-stage'));
  root.render(<StageBoundary><I18nProvider initialLocale="zh-CN" initialResources={zh}><ThemeProvider>
    <MediaStageProvider value={stage.id}><PblActivityProvider classroomId={stage.id}>
      <Classroom id={stage.id}/><Toaster position="top-center"/>
    </PblActivityProvider></MediaStageProvider>
  </ThemeProvider></I18nProvider></StageBoundary>);
  const latestProjects=new Map(scenes.flatMap(scene=>{
    const project=projectOf(scene);
    return project?[[scene.id,projectRuntime(project)] as const]:[];
  }));
  const fingerprint=({updatedAt,...state}:ReturnType<typeof projectRuntime>)=>JSON.stringify(state);
  const fingerprints=new Map([...latestProjects].map(([id,project])=>[id,fingerprint(project)]));
  const startedProjects=new Set(Object.keys(projectProgress??{}));
  let accessGeneration=0, playbackSequence=0, projecting=false, draftVisible=false;
  let parked:DocumentProjection|undefined,beforeEdit:PlaybackPosition|undefined;
  const restorePlayback=(position:PlaybackPosition)=>bridge.restorePlayback(position,canJumpWithinReconstructablePrefix);
  const projectDocument=(next:DocumentProjection)=>{
    const {stage:previous}=useStageStore.getState();
    useStageStore.setState(next);
    if(previous?.generatedAgentConfigs!==next.stage.generatedAgentConfigs)
      applyGeneratedAgentsToRegistry(next.stage.id,next.stage.generatedAgentConfigs??[]);
  };
  const withProgress=(documents:Scene[])=>documents.map(scene=>{
    const learner=latestProjects.get(scene.id),project=projectOf(scene);
    if(!learner || !project || scene.content.type!=='pbl')return scene;
    const {milestones,...state}=learner;
    const merged={...project,...state,milestones:project.milestones.map(milestone=>{
      const progress=milestones.find(item=>item.id===milestone.id);
      if(!progress)return milestone;
      return {...milestone,status:progress.status,internalAssessment:progress.internalAssessment,
        microtasks:milestone.microtasks.map(task=>({...task,...progress.microtasks.find(item=>item.id===task.id)}))};
    })};
    return {...scene,content:{...scene.content,projectV2:merged}};
  });
  bridge.isEditing=()=>projecting || useStageStore.getState().mode==='edit';
  bridge.accessGeneration=()=>accessGeneration;
  bridge.playbackSequence=()=>playbackSequence;
  bridge.movePlayback=()=>++playbackSequence;
  bridge.captureBeforeEdit=()=>{
    bridge.pause?.();
    const selected=useStageStore.getState().currentSceneId;
    return bridge.capturePlayback(selected);
  };
  bridge.recoverEditEntry=(position:PlaybackPosition)=>{
    const current=useStageStore.getState();
    const selected=current.getCurrentScene();
    if(!selected || selected.id!==position.sceneId || current.mode!=='playback')return;
    restorePlayback(position);
    // Reuse the native [currentScene] initialization; do not replace the iframe
    // or leave a second playback root that could tear down the new one.
    useStageStore.setState({scenes:current.scenes.map((scene:Scene)=>scene===selected?{...scene}:scene)});
  };
  bridge.finishEdit=()=>{
    const canvas=useCanvasStore.getState();
    if(canvas.whiteboardOpen)canvas.setWhiteboardOpen(false);
    const current=useStageStore.getState();
    parked={stage:current.stage??stage,scenes:current.scenes,currentSceneId:current.currentSceneId};
    const sceneId=publishedScenes.find(scene=>scene.id===current.currentSceneId)?.id ?? beforeEdit?.sceneId ?? publishedScenes[0].id;
    const position=beforeEdit?.sceneId===sceneId ? beforeEdit : {sceneId,completed:false};
    projecting=true;
    try{
      ++playbackSequence;
      restorePlayback(position);
      projectDocument({stage,scenes:withProgress(publishedScenes),currentSceneId:sceneId});
      current.setMode('playback');
      bridge.scene(sceneId);
      draftVisible=false;
      beforeEdit=undefined;
    }finally{projecting=false;}
  };
  bridge.activateEditor=(position:PlaybackPosition)=>{
    projecting=true;
    try{
      beforeEdit=position;
      useStageStore.getState().setMode('edit');
      if(parked){projectDocument({...parked,scenes:withProgress(parked.scenes)});parked=undefined;}
      draftVisible=true;
      const layer=document.querySelector<HTMLElement>('[data-mentory-edit-layer]');
      if(layer)layer.inert=false;
      delete document.body.dataset.mentoryEditorParked;
    }finally{projecting=false;}
  };
  bridge.setAccess=(allowed:boolean)=>{
    const current=useStageStore.getState();
    if(current.isOwner===allowed)return;
    ++accessGeneration;
    if(allowed || !draftVisible){current.setViewerAccess({isOwner:allowed});return;}
    // Park the authoring projection, not the archive's learning state.
    parkStageEditors();
    const layer=document.querySelector<HTMLElement>('[data-mentory-edit-layer]');
    if(layer)layer.inert=true;
    document.body.dataset.mentoryEditorParked='true';
    const {stage:editStage,scenes:editScenes,currentSceneId}=useStageStore.getState();
    parked={stage:editStage??stage,scenes:editScenes,currentSceneId};
    if(current.mode!=='edit')bridge.pause?.();
    const savedPosition=current.mode==='edit' && beforeEdit?.sceneId===currentSceneId ? beforeEdit : bridge.capturePlayback(currentSceneId);
    const nextScenes=withProgress(publishedScenes);
    const nextScene=nextScenes.find(scene=>scene.id===savedPosition.sceneId)??nextScenes[0];
    const position=nextScene.id===savedPosition.sceneId?savedPosition:{sceneId:nextScene.id,completed:false};
    const keepMedia=current.mode==='playback' && editScenes.find((scene:Scene)=>scene.id===currentSceneId)===nextScene;
    projecting=true;
    try{
      current.setViewerAccess({isOwner:false});
      if(!keepMedia){
        ++playbackSequence;
        restorePlayback(position);
      }
      const scenes=current.mode==='edit' ? nextScenes.map(scene=>scene===nextScene?{...scene}:scene) : nextScenes;
      projectDocument({stage,scenes,currentSceneId:position.sceneId});
      current.setMode('playback');
      const canvas=useCanvasStore.getState();
      if(canvas.whiteboardOpen)canvas.setWhiteboardOpen(false);
      bridge.scene(useStageStore.getState().currentSceneId);
      draftVisible=false;
      beforeEdit=undefined;
    }finally{projecting=false;}
  };
  const saveProgress=async id=>{
    const project=latestProjects.get(id);
    const toastId='project-progress-'+id;
    const response=await window.mentoryStage.saveProjectProgress(id,project).catch(()=>({ok:false}));
    if(latestProjects.get(id)!==project)return;
    if(response.ok)toast.dismiss(toastId);
    else toast.error(response.error || '项目进度暂时无法保存。',{id:toastId,duration:Infinity,
      ...(response.status!==409 && {action:{label:'重试保存',onClick:()=>void saveProgress(id)}}),
    });
  };
  useStageStore.subscribe((next,previous)=>{
    const sceneChanged=next.currentSceneId!==previous.currentSceneId;
    if(sceneChanged || (next.scenes!==previous.scenes && next.mode!=='edit' && previous.mode!=='edit' &&
        next.getCurrentScene()!==previous.scenes.find((scene:Scene)=>scene.id===previous.currentSceneId)))++playbackSequence;
    if(projecting)return;
    if(next.mode!=='edit' && (sceneChanged || previous.mode==='edit')){
      const canvas=useCanvasStore.getState();
      if(canvas.whiteboardOpen)canvas.setWhiteboardOpen(false);
      window.mentoryStage.scene(next.currentSceneId);
    }
    if(!projectProgress || next.scenes===previous.scenes || next.mode==='edit')return;
    for(const scene of next.scenes){
      const pbl=projectOf(scene);
      if(!publishedProjects.has(scene.id) || !pbl)continue;
      const project=projectRuntime(pbl);
      const serialized=fingerprint(project);
      if(fingerprints.get(scene.id)===serialized)continue;
      fingerprints.set(scene.id,serialized);
      // Upstream creates empty threads and opens the first task while drawing the hero.
      if(!startedProjects.has(scene.id) && project.uiPhase==='hero')continue;
      startedProjects.add(scene.id);
      latestProjects.set(scene.id,project);
      void saveProgress(scene.id);
    }
  });
  window.mentoryStage.draft=()=>({stage:useStageStore.getState().stage,
    scenes:useStageStore.getState().scenes.map(scene=>{
      const project=publishedProjects.get(scene.id);
      // Native Pro edits the project's scene (e.g. title and narration), not
      // the project design. Project content in the playback store is learner state.
      return project?{...scene,content:project}:scene;
    })});
  window.mentoryStage.scene(sceneId || scenes[0].id);
};

