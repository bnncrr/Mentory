import {useEffect,useRef} from 'react';

// Use the native workbench's controlled buffers without loading an editor worker
// into the opaque-origin classroom iframe.
export function CodeEditor({path,value,target,readOnly,readOnlyReason,onChange,onSave,onTargetConsumed}){
  const field=useRef<HTMLTextAreaElement>(null);
  useEffect(()=>{
    if(!target || !field.current)return;
    const lines=value.split('\n');
    const offset=line=>lines.slice(0,Math.max(0,line-1)).reduce((sum,text)=>sum+text.length+1,0);
    field.current.focus();
    field.current.setSelectionRange(offset(target.line??1),offset((target.end??target.line??1)+1));
    onTargetConsumed(target.requestId);
  },[target,value,onTargetConsumed]);
  return <textarea ref={field} aria-label={path} spellCheck={false} value={value} readOnly={readOnly}
    title={readOnly?readOnlyReason:undefined} className="h-full min-h-28 w-full resize-none bg-background p-3 font-mono text-sm text-foreground"
    onChange={event=>onChange(event.target.value)} onKeyDown={event=>{
      event.stopPropagation();
      if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='s'){
        event.preventDefault();
        if(!readOnly)onSave();
      }
    }}/>;
}
