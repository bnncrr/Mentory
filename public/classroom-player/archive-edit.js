export const supportsNativeClassroomEdits = archive => archive?.formatVersion===4;

// The archive keeps historical roles; native Stage and Pi share the projection.
export function stageClassroomAgents(agents){
  return agents.map(({id,name,role,persona=''})=>{
    const nativeRole=role==='teacher'||role==='assistant'?role:'student';
    return {id,name,role:nativeRole,persona,priority:{teacher:10,assistant:7,student:5}[nativeRole]};
  });
}
