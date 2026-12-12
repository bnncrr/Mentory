// Every snapshot stays immutable. The course index publishes one snapshot per
// source directory; citations can still open the older snapshot and material IDs.
import path from 'node:path';

export function collectionChanges(previous, next) {
  const before=new Map(previous.files.map(file=>[file.relative,file.sha256]));
  let added=0, changed=0;
  for(const file of next.files){
    if(!before.has(file.relative))added++;
    else if(before.get(file.relative)!==file.sha256)changed++;
    before.delete(file.relative);
  }
  return {added,changed,removed:before.size};
}

export function replaceSource(course, trash, previousSources, next, entries, assetPaths, relativeUrl, {keepRemoved=false}={}) {
  const previous=previousSources.at(-1), newId=next.id, oldIds=new Set(previousSources.map(source=>source.id));
  const previousFiles=new Map(), archivedById=new Map((course.materialHistory||[]).map(row=>[row.id,row]));
  const history=course.collectionHistory ||= [];
  const versions=new Map([...history,...previousSources].map(item=>[item.id,item]));
  course.collectionHistory=[...versions.values()].filter(source=>source.id!==newId);
  const mounted={...next};
  if(previousSources.some(source=>source.contentsOnly))mounted.contentsOnly=true;
  const index=course.collections.findIndex(source=>oldIds.has(source.id));
  course.collections=course.collections.filter(source=>!oldIds.has(source.id));
  course.collections.splice(index,0,mounted);
  const parent=course.collectionParents?.[previous.id];
  for(const id of oldIds)if(course.collectionParents)delete course.collectionParents[id];
  if(parent)course.collectionParents[newId]=parent;

  const current=new Map(), location=record=>record.locations||[];
  const removedPaths=new Map();
  if(keepRemoved){
    for(const record of trash){
      for(const loc of location(record)){
        if(loc.collection===newId || versions.get(loc.collection)?.identity===next.identity)
          removedPaths.set(loc.relative,record);
      }
    }
  }
  for(const [list,removed] of [[course.materials,false],[trash,true]]){
    for(let i=list.length-1;i>=0;i--){
      const record=list[i], oldLocations=location(record).filter(loc=>oldIds.has(loc.collection));
      if(keepRemoved && removed){
        current.set(record.id,record);
        continue;
      }
      if(oldLocations.length){
        for(const loc of oldLocations){
          // A legacy row with several paths applied its edits to the one
          // visible occurrence. Preserve the old row, not its guessed scope.
          const mount=versions.get(loc.collection)?.mount ?? 'source-collections/'+loc.collection;
          if(record.relativePath===mount+'/'+loc.relative)previousFiles.set(loc.relative,{record,removed});
        }
        const retained=location(record).filter(loc=>!oldIds.has(loc.collection));
        if(!retained.length && record.source==='directory'){
          list.splice(i,1);
          // Keep the exact name, original URL, extraction and source paths for
          // references, even when a later version removes the file entirely.
          archivedById.set(record.id,record);
          continue;
        }
        record.locations=retained;
      }
      current.set(record.id,record);
    }
  }
  const replacements=new Map();
  const replaceTrashId=(original,replacement)=>{
    if(!original?.removedIn||original.id===replacement)return;
    let ids=replacements.get(original.id);
    if(!ids)replacements.set(original.id,ids=new Set());
    ids.add(replacement);
  };
  for(const {file,record:prepared} of entries){
    const suppressed=removedPaths.get(file.relative);
    if(suppressed && suppressed.id!==prepared.id)continue;
    const atPath=previousFiles.get(file.relative);
    let record=current.get(prepared.id);
    if(!record){
      const original=archivedById.get(prepared.id)||prepared;
      const relativePath=(next.mount??'source-collections/'+newId)+'/'+file.relative;
      record={...original,locations:[],relativePath,path:path.join(course.workDir,relativePath),
        sourcePath:path.join(next.root,file.relative),url:relativeUrl(course,newId,file.relative)};
      // Organization follows the source file when its contents change. A
      // manual rename differs from the name of the original archive entry.
      const old=atPath?.record;
      record.name=old && old.name!==path.basename(old.relativePath) ? old.name : path.basename(file.relative);
      if(old && Object.hasOwn(old,'indexSection'))record.indexSection=old.indexSection;
      if(old && course.sections?.[old.id]!=null && record.indexSection==null)record.indexSection=course.sections[old.id];
      const removed=atPath?.removed===true;
      if(removed){
        record.removedAt=old.removedAt;
        if(old.removedIn)record.removedIn=old.removedIn;
      }else{delete record.removedAt;delete record.removedIn;}
      (removed?trash:course.materials).push(record);
      current.set(record.id,record);
    }
    record.locations ||= [];
    if(!record.locations.some(loc=>loc.collection===newId && loc.relative===file.relative))
      record.locations.push({collection:newId,relative:file.relative,url:relativeUrl(course,newId,file.relative)});
    if(atPath?.removed && record.removedIn===atPath.record.removedIn)replaceTrashId(atPath.record,record.id);
  }
  const newAssets=new Set(assetPaths);
  for(const [id,edit] of Object.entries(course.assetEdits||{})){
    const match=/^entry:([a-f0-9]{64}):(.+)$/s.exec(id);
    if(!match||!oldIds.has(match[1]))continue;
    const relative=match[2];
    if(!newAssets.has(relative))continue;
    const replacement='entry:'+newId+':'+relative;
    course.assetEdits[replacement]={...edit};
    replaceTrashId({...edit,id},replacement);
  }
  if(replacements.size){
    for(const group of course.trashedFolders||[]){
      group.ids=[...new Set(group.ids.flatMap(id=>replacements.has(id)?[...replacements.get(id),...(trash.some(row=>row.id===id)?[id]:[])]:[id]))];
    }
  }
  // Active files have their own metadata; the old content-addressed URL and
  // manifest already preserve their original bytes.
  course.materialHistory=[...archivedById.values()].filter(file=>!current.has(file.id));
}
