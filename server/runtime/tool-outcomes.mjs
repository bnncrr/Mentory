export function toolOutcome(name,{isError,value}){
  if(isError===true)return {status:'failed',reason:'tool-error'};
  if(isError!==false)return {status:'unknown'};
  if(name==='bash' || name==='pwsh'){
    // DSH acknowledges background jobs before they exit and omits the
    // structured process value from durable conversation messages.
    if(value?.kind==='background' || value?.kind==='promoted')return {status:'pending'};
    if(value?.kind!=='foreground')return {status:'unknown'};
    if(typeof value.stopped==='string')return {status:'stopped'};
    if(Number.isSafeInteger(value.exitCode) && value.exitCode!==0)return {status:'failed',reason:'command-exit',exitCode:value.exitCode};
    if(value.timedOut===true || value.aborted===true || typeof value.signal==='string' ||
      value.sandbox?.denied===true || value.sandbox?.runnerFailed===true)
      return {status:'failed',reason:'command-interrupted'};
    return value.exitCode===0?{status:'completed',exitCode:0}:{status:'unknown'};
  }
  return {status:'completed'};
}
