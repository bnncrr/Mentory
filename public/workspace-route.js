// Hash paths use URI segments, query values use form encoding. Never decode
// the entire hash (an encoded slash or question mark can belong to an ID).
export function addressOf(kind, ids=[], query) {
  const search=new URLSearchParams(query).toString();
  return '#'+[kind,...ids].map(encodeURIComponent).join('/')+(search?'?'+search:'');
}

export function parseAddress(hash) {
  const start=hash.indexOf('?');
  const path=start<0?hash:hash.slice(0,start);
  const query=new URLSearchParams(start<0?'':hash.slice(start+1));
  const parts=[];
  let invalid=!path.startsWith('#');
  try {
    for(const part of path.slice(1).split('/')){
      if(!part){invalid=true;break;}
      parts.push(decodeURIComponent(part));
    }
    if(start>=0)decodeURIComponent(hash.slice(start+1));
  } catch {invalid=true;}
  const [kind,...ids]=parts;
  const [id,child,index]=ids;
  const shape={
    course:ids.length<=1 || ids.length===2 && child==='videos',
    chat:ids.length===1 || ids.length===2,
    files:ids.length<=1 || ids.length===2 && id==='advisor' && child==='study-plan',
    plan:!ids.length, settings:ids.length<=1, video:ids.length===2,
    records:ids.length===1 || ids.length===2, board:ids.length===3,
    'board-submission':ids.length===2 || ids.length===3 && /^[1-9]\d*$/.test(index) && Number.isSafeInteger(+index),
  };
  const repeated=new Set(query.keys()).size!==query.size;
  const badPage=query.has('page') && (!/^[1-9]\d*$/.test(query.get('page')) || !Number.isSafeInteger(+query.get('page')));
  return {kind,ids,query,invalid:invalid || shape[kind]!==true || repeated || badPage};
}

// A history entry is usable only in the tab and space that minted it.
// Session storage also lets us check the immediate predecessor after reload.
export function createJournal(space,storage) {
  const key='mentory.navigation.'+space;
  let tab;
  try {
    tab=storage.getItem(key) || crypto.randomUUID();
    storage.setItem(key,tab);
  } catch {tab=crypto.randomUUID();}
  const slots=new Map();
  function lookup(index){
    try{return JSON.parse(storage.getItem(key+'.'+index))??slots.get(index);}
    catch{return slots.get(index);}
  }
  function remember(entry){
    const {id,address,index}=entry;
    slots.set(index,{id,address});
    try{storage.setItem(key+'.'+index,JSON.stringify({id,address}));}catch{}
    return entry;
  }
  function read(entry,address){
    if(entry?.space!==space || entry.tab!==tab || entry.address!==address)return;
    const slot=lookup(entry.index);
    if(slot?.id===entry.id && slot.address===address)return entry;
  }
  function source(entry){
    if(!read(entry,entry?.address) || !entry.previous)return;
    const previous=lookup(entry.index-1);
    if(previous?.id===entry.previous && previous.address===entry.source)return previous.address;
  }
  function create(address,previous){
    return remember({space,tab,id:crypto.randomUUID(),index:(previous?.index??-1)+1,
      previous:previous?.id,source:previous?.address,address});
  }
  return {read,remember,source,create};
}
