import {useLayoutEffect,useRef,useSyncExternalStore,type RefObject} from 'react';
import {useStageStore} from '@/lib/store';

type SaveBridge={
  draft():unknown;
  save(operationId:string,draft:unknown):Promise<{ok:true}|{ok:false;error:string}>;
};

const pendingComposition=new Set<HTMLTextAreaElement>();
const commitSpeechInputs=new Map<HTMLTextAreaElement,(leaving?:boolean)=>void>();
const canEdit=()=>{const state=useStageStore.getState();return state.mode==='edit' && !state.readOnly;};
let parkingEditors=false;

let submitted:{body:string,id:string}|null=null;
let saveState={saving:false,notice:''};
const saveListeners=new Set<()=>void>();
const listenSave=(listener:()=>void)=>{saveListeners.add(listener);return ()=>{saveListeners.delete(listener);};};
const updateSave=(saving:boolean,notice='')=>{
  saveState={saving,notice};
  for(const listener of saveListeners)listener();
};
export const stageSaveInProgress=()=>saveState.saving;

export function parkStageEditors(){
  parkingEditors=true;
  try{
    for(const flush of commitSpeechInputs.values())flush(true);
    document.querySelector<HTMLDialogElement>('dialog.mentory-stage-saving[open]')?.close();
    const field=document.activeElement;
    if(field instanceof HTMLElement && field.closest('[data-mentory-edit-layer]'))field.blur();
  }finally{parkingEditors=false;}
}

// Keep OpenMAIC's own action/undo commit; only change when it reads the field.
export function useStageSpeechCommit(ref:RefObject<HTMLTextAreaElement|null>,commit:(value:string,imeDraft:boolean)=>void){
  const current=useRef(commit);
  useLayoutEffect(()=>{current.current=commit;},[commit]);
  useLayoutEffect(()=>{
    const field=ref.current;
    if(!field)return;
    let composition:{before:string;prefix:string;suffix:string;data?:string;expected?:string}|undefined;
    let confirmed:string|undefined;
    const clear=()=>{composition=undefined;confirmed=undefined;pendingComposition.delete(field);};
    const flush=(leaving=false)=>{
      if(!canEdit() || !leaving && (parkingEditors || composition))return;
      const imeDraft=Boolean(composition) || confirmed!==undefined;
      const value=composition?.before ?? confirmed ?? field.value;
      clear();
      current.current(value,imeDraft);
    };
    const start=()=>{
      if(parkingEditors || !canEdit())return;
      const before=composition?.before ?? confirmed ?? field.value;
      composition={before,prefix:before.slice(0,field.selectionStart),suffix:before.slice(field.selectionEnd)};
      confirmed=undefined;
      pendingComposition.add(field);
    };
    const confirm=(value:string)=>{
      clear();
      confirmed=value;
      if(document.activeElement!==field)flush();
    };
    const end=(event:CompositionEvent)=>{
      if(!composition || parkingEditors || !canEdit())return;
      pendingComposition.delete(field);
      if(!event.data){confirm(composition.before);return;}
      composition.data=event.data;
      composition.expected=composition.prefix+event.data+composition.suffix;
      // The final update may already be in the textarea, even when the last
      // input still had isComposing set. Otherwise wait for the matching input.
      if(field.value===composition.expected)confirm(field.value);
    };
    const input=(event:Event)=>{
      if(parkingEditors || !canEdit())return;
      const {inputType,isComposing,data}=event as InputEvent;
      const ime=isComposing || inputType==='insertFromComposition' ||
        inputType==='insertCompositionText' || inputType==='deleteCompositionText';
      if(composition){
        if(composition.expected===undefined)return;
        if((ime || data===composition.data) && field.value===composition.expected){confirm(field.value);return;}
      }
      if(!ime)clear(); // The next ordinary edit belongs to the normal native draft.
    };
    field.addEventListener('compositionstart',start);
    field.addEventListener('compositionend',end);
    field.addEventListener('input',input);
    commitSpeechInputs.set(field,flush);
    return ()=>{
      field.removeEventListener('compositionstart',start);
      field.removeEventListener('compositionend',end);
      field.removeEventListener('input',input);
      clear();
      commitSpeechInputs.delete(field);
    };
  },[ref]);
  return ()=>{
    const field=ref.current;
    if(field)commitSpeechInputs.get(field)?.();
  };
}

export function StageSave() {
  const {notice,saving}=useSyncExternalStore(listenSave,()=>saveState);
  const progress=useRef<HTMLDialogElement>(null);
  useLayoutEffect(()=>{
    const dialog=progress.current;
    if(saving && dialog && !dialog.open && canEdit())dialog.showModal();
    return ()=>{if(dialog?.open)dialog.close();};
  },[saving]);
  return <div className="mentory-stage-save">
    <button type="button" disabled={saving} onPointerDown={event=>{
      if(pendingComposition.size)event.preventDefault();
    }} onClick={async()=>{
      const dialog=progress.current;
      if(!canEdit() || saveState.saving || !dialog || dialog.open)return;
      if(pendingComposition.size){updateSave(false,'请先确认输入法里的文字，再保存。');return;}
      updateSave(true);
      let message;
      try {
        const bridge=(window as typeof window & {mentoryStage?:SaveBridge}).mentoryStage;
        if(!bridge)throw Error('课堂保存尚未就绪。');
        for(const flush of commitSpeechInputs.values())flush(true);
        // Other native controls may commit on blur when the dialog takes focus.
        dialog.showModal();
        const body=JSON.stringify(bridge.draft());
        if(submitted?.body!==body)submitted={body,id:crypto.randomUUID()};
        const response=await bridge.save(submitted.id,JSON.parse(submitted.body));
        if(response.ok)submitted=null;
        message=response.ok?'课堂已保存':response.error;
      } catch {message='课堂未能保存，请重试。';}
      finally {dialog.close();updateSave(false,message);}
    }}>保存新版本</button>
    <dialog ref={progress} className="mentory-stage-saving" aria-label="正在保存课堂"
      onCancel={event=>event.preventDefault()} onKeyDown={event=>event.stopPropagation()}>
      <p role="status">正在保存课堂…</p>
    </dialog>
    {notice && <span role="status">{notice}</span>}
  </div>;
}
