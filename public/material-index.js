// Course organization is separate from the original file locations used by citations.
export const pathParts = value => String(value || '').split('/').filter(Boolean);
export const joinDirectory = (...parts) => parts.filter(Boolean).join('/');
export const parentDirectory = path => pathParts(path).slice(0,-1).join('/');
export const withinDirectory = (folder,parent) => !parent || folder===parent || folder.startsWith(parent+'/');
const collator = new Intl.Collator('zh-CN',{numeric:true});

export function collectionNames(course) {
  const collections=course.collections || [], names=new Map();
  for(const collection of collections){
    const peers=collections.filter(other=>other!==collection && other.name===collection.name);
    let label=collection.name;
    if(peers.length){
      const parts=pathParts(collection.root || label);
      for(let depth=2;depth<=parts.length;depth++){
        label=parts.slice(-depth).join(' › ');
        if(peers.every(other=>pathParts(other.root||other.name).slice(-depth).join(' › ')!==label))break;
      }
      if(peers.some(other=>other.root===collection.root))label+=' · '+collection.id.slice(0,6);
    }
    names.set(collection.id,label);
  }
  return names;
}
export function directoryEntries(course, manifests=[]) {
  const names=collectionNames(course), entries=[];
  const unwrapped=new Set((course.collections||[]).filter(c=>c.contentsOnly).map(c=>c.id));
  const sourceFolder=(id,relative,sourcePath)=>joinDirectory(course.collectionParents?.[id],
    parentDirectory(unwrapped.has(id)?relative:sourcePath));
  const append=(file, folder, sourcePaths=[], sourceUrls=[], asset=false)=>{
    const parts=pathParts(folder);
    entries.push({id:file.id,name:file.name,path:joinDirectory(...parts,file.name),folder:parts.join('/'),parts,url:file.url,size:file.size,
      pages:file.pages,createdAt:file.createdAt,asset,sourcePaths,sourceUrls,...(file.directory && {directory:true})});
  };
  for(const file of course.materials || course.files || []){
    const locations=file.locations || [];
    const sourcePaths=locations.map(loc=>joinDirectory(names.get(loc.collection),loc.relative));
    const primary=locations[0];
    const section=file.indexSection ?? course.sections?.[file.id] ?? sourceFolder(primary?.collection,primary?.relative,sourcePaths[0]);
    append(file,section,sourcePaths,locations.map(loc=>loc.url));
  }
  for(const manifest of manifests){
    for(const asset of manifest.files){
      if(!asset.asset)continue;
      const id='entry:'+manifest.id+':'+asset.relative;
      const edits=course.assetEdits?.[id];
      if(edits?.removedAt)continue;
      const source=joinDirectory(names.get(manifest.id)||manifest.name,asset.relative);
      const url='/files/courses/'+encodeURIComponent(course.id)+'/source-collections/'+encodeURIComponent(manifest.id)+'/'+pathParts(asset.relative).map(encodeURIComponent).join('/');
      append({id,name:edits?.name || pathParts(asset.relative).at(-1),size:asset.size,url},edits?.section ?? sourceFolder(manifest.id,asset.relative,source),[source],[url],true);
    }
  }
  return entries;
}

export function directoryFolders(course,entries) {
  const counts=new Map([['',entries.length]]);
  const add=(folder,count)=>{
    let full='';
    for(const part of pathParts(folder)){
      full=joinDirectory(full,part);
      counts.set(full,(counts.get(full)||0)+count);
    }
  };
  for(const folder of course.libraryFolders || [])add(folder,0);
  const names=collectionNames(course);
  for(const collection of course.collections||[]){
    const base=joinDirectory(course.collectionParents?.[collection.id],collection.contentsOnly?'':names.get(collection.id));
    for(const folder of collection.emptyDirectories||[])add(joinDirectory(base,folder),0);
  }
  for(const entry of entries)add(entry.folder,1);
  return counts;
}

export function collectionFileCount(collection) {
  return collection.count ?? (collection.documents || 0) + (collection.assets || 0);
}
export function courseFileCount(course) {
  if(Number.isSafeInteger(course.showcaseFileCount))return course.showcaseFileCount;
  const active=(course.materials || course.files || []).length;
  const sources=new Set((course.collections||[]).map(c=>c.id));
  const removed=Object.entries(course.assetEdits||{}).filter(([id,edit])=>edit.removedAt && sources.has(id.split(':',2)[1])).length;
  return active+(course.collections||[]).reduce((n,c)=>n+(c.assets||0),0)-removed;
}
export const sortEntries = (a,b) => collator.compare(a.name,b.name) || collator.compare(a.path,b.path) || String(a.id||'').localeCompare(String(b.id||''));

export function normalizeDirectory(value) {
  if(typeof value!=='string' || value.length>1024)throw Object.assign(new Error('请使用 1024 字以内的课程目录路径。'),{status:400});
  if(!value.trim())return '';
  const parts=value.split('/').map(part=>part.trim());
  if(parts.some(part=>!part||part==='.'||part==='..'||part.length>180||/[\\\x00-\x1f\x7f]/u.test(part)))
    throw Object.assign(new Error('目录名应为 1 至 180 个字符，层级之间用 / 分开。'),{status:400});
  return parts.join('/');
}

// Resolve only registered locations. Equal names or bytes do not identify a file.
export function physicalPage(url) {
  const value=new URLSearchParams(url.hash.slice(1)).get('page');
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
}
export function linkedMaterial(files,url) {
  const matches=path=>{
    if(!path)return false;
    const address=new URL(path,url.origin);
    return address.origin===url.origin && address.pathname===url.pathname;
  };
  return files.find(file=>matches(file.url) || file.sourceUrls?.some(matches) ||
    file.locations?.some(place=>matches(place.url)));
}

// Build once per course view. A URL fragment locates content within a file.
export function learningSourceResolver(files=[],markdownPath) {
  const byId=new Map(), byUrl=new Map(), byName=new Map();
  const base=url=>String(url||'').split('#',1)[0];
  for(const file of files){
    if(file.id)byId.set(file.id,file);
    if(file.url)byUrl.set(base(file.url),file);
    if(file.name)byName.set(file.name,byName.has(file.name)?null:file);
  }
  return source=>{
    const ref=typeof source==='string'?{name:source}:source;
    const id=ref.materialId||ref.fileId||ref.id;
    const name=ref.name||ref.title||ref.fileName||ref.materialName||ref.path;
    const url=ref.url||ref.href||ref.sourceUrl;
    let file=id?byId.get(id):url?byUrl.get(base(url)):byId.get(name)||byName.get(name);
    if(id && url && base(file?.url)!==base(url))file=undefined;
    const title=file?.name||name||id||'课程材料';
    const pages=[ref.page??ref.pageNumber??ref.pages].flat().map(Number)
      .filter(page=>Number.isSafeInteger(page)&&page>0);
    const relative=markdownPath && file?.relativePath;
    const href=relative?markdownPath(relative):file?.url;
    if(!href || !relative && !/^(?:\/files\/|https?:\/\/)/i.test(href)){
      return [{label:title+(pages.length?' · 第 '+pages.join('、')+' 页':'')}];
    }
    const path=base(href);
    const fragment=String(url||file.url||'').match(/#.*$/)?.[0]||'';
    return (pages.length?pages:[null]).map(page=>({
      label:title+(page?' · 第 '+page+' 页':''),
      url:path+(page && /\.pdf(?:$|\?)/i.test(path)?'#page='+page:fragment),
    }));
  };
}
