import {useRef,type FormEvent,type MouseEvent,type TouchEvent} from 'react';
import {nanoid} from 'nanoid';
import type {PPTCodeElement} from '@openmaic/dsl';
import {BaseCodeElement} from '@/components/slide-renderer/components/element/CodeElement/BaseCodeElement';
import {useCanvasOperations} from '@/lib/hooks/use-canvas-operations';
import {useHistorySnapshot} from '@/lib/hooks/use-history-snapshot';

export function EditableCodeElement({elementInfo,selectElement}:{
  elementInfo:PPTCodeElement;
  selectElement:(event:MouseEvent|TouchEvent,element:PPTCodeElement)=>void;
}) {
  const dialog=useRef<HTMLDialogElement>(null);
  const {updateElement}=useCanvasOperations();
  const {addHistorySnapshot}=useHistorySnapshot();
  const source=elementInfo.lines.map(line=>line.content).join('\n');
  function edit(){
    if(elementInfo.lock||dialog.current.open)return;
    const form=dialog.current.querySelector<HTMLFormElement>('form');
    form.elements.namedItem('language').value=elementInfo.language;
    form.elements.namedItem('source').value=source;
    dialog.current.showModal();
  }
  function save(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    const value=new FormData(event.currentTarget);
    const language=String(value.get('language')).trim().toLowerCase();
    const next=String(value.get('source'));
    if(next!==source || language!==elementInfo.language){
      const lines=next.split('\n').map((content,index)=>({id:elementInfo.lines[index]?.id??nanoid(),content}));
      updateElement({id:elementInfo.id,props:{language,lines}});
      addHistorySnapshot();
    }
    dialog.current.close();
  }
  const {left,top,width,height,rotate}=elementInfo;
  return <div className="mentory-editable-code" style={{position:'absolute',left,top,width,height,transform:`rotate(${rotate}deg)`}}>
    <div aria-hidden="true" style={{position:'absolute',inset:0,pointerEvents:'none'}}>
      <BaseCodeElement elementInfo={{...elementInfo,left:0,top:0,rotate:0}}/>
    </div>
    <button type="button" className="mentory-code-hit" aria-label="编辑代码块"
      onMouseDown={event=>selectElement(event,elementInfo)}
      onTouchStart={event=>selectElement(event,elementInfo)}
      onDoubleClick={event=>{event.stopPropagation();edit();}}
      onKeyDown={event=>{if(event.key==='Enter' || event.key===' '){event.preventDefault();event.stopPropagation();edit();}}}/>
    <dialog ref={dialog} className="mentory-code-dialog" aria-label="编辑代码块">
      <form onSubmit={save}>
        <label>代码语言<input name="language" maxLength={24} required pattern="[a-z0-9_+#\\-]+" /></label>
        <label>代码<textarea name="source" rows={10} maxLength={8000} autoFocus/></label>
        <div><button type="button" onClick={()=>dialog.current.close()}>取消</button><button type="submit">应用代码</button></div>
      </form>
    </dialog>
  </div>;
}
