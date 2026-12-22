import {editableWidgetLabels} from './widget-labels.mjs';
import {constants} from 'node:fs';
import {createHash} from 'node:crypto';
import {open} from 'node:fs/promises';
import path from 'node:path';
import {readEvidenceBytes} from './submission-evidence.mjs';
import {boardReferenceFields,boardReferenceFormulas,boardReferenceKey,boardReferenceSource,storedBoardReferences} from '../public/board-reference.js';
import {MAX_BOARD_PASSAGE} from '../public/board-passage.js';
import {verifyBoardPassage} from './board-passage.mjs';

const captureId = /^[a-z0-9-]+$/i;
const capturePath = /^\/files\/submissions\/([a-z0-9-]+)\.png$/i;

// Resolve only a capture URL obtained from the scoped student message. The
// image attachment service additionally decodes the bytes before publishing.
export async function savedViewportPng(store,teacherId,url,sha256,maxBytes) {
  const id=capturePath.exec(url)?.[1];
  if (!id) return null;
  const run=store.getRun?.(id);
  if (run?.teacherId && run.teacherId!==teacherId) return null;
  const {bytes}=await readEvidenceBytes(store.dataDir,path.join(store.dataDir,'submissions',id+'.png'),sha256);
  return bytes?.length<=maxBytes && bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')) ? bytes : null;
}

// All lookups describe a saved submission. A teacher's current board can move
// ahead even between processing a student message and opening its history.
function historyData(source, messageTime) {
  const board = source?.board;
  return {
    board: Array.isArray(board?.pages) && board.pages.length ? board : null,
    pageId: source?.pageId || board?.currentPageId,
    imageUrl: source?.imageUrl,
    imageSha256: source?.imageSha256,
    boardImages: source?.boardImages,
    createdAt: messageTime || source?.createdAt,
    viewport: source?.viewport,
    captureScale: source?.captureScale,
    snapshotWidgetMismatches: source?.snapshotWidgetMismatches,
  };
}

export function compactBoardHistory(message) {
  const saved = message.submission;
  if (!message.id || !saved) return message;
  const {board, ...meta} = historyData(saved, message.createdAt);
  const page = board?.pages.find(p => p.id === meta.pageId) || board?.pages[0];
  return {...message, submission: {id:saved.id, imageUrl:meta.imageUrl, createdAt:meta.createdAt, pageTitle:page?.title}};
}

export async function historyFromCapture(dataDir, id, {verifyIdentity=false}={}) {
  if (!captureId.test(id)) return null;
  const filename = path.join(dataDir, 'submissions', id + '.json');
  let file;
  try {
    file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
    const saved = JSON.parse(await file.readFile('utf8'));
    if (verifyIdentity && (!saved || typeof saved!=='object' || Array.isArray(saved) || saved.id!=null && saved.id!==id))
      throw Error('截图保存记录与原提交不对应。');
    if (saved.id && saved.id !== id) return null;
    return historyData(saved);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally { await file?.close(); }
}

export async function historyFromMessage(store, dataDir, teacherId, messageId, {studentOnly=false}={}) {
  const msg = store.getMessage(teacherId, messageId);
  if (studentOnly && (msg?.role !== 'user' || msg.source?.kind === 'delegation')) return null;
  if (!msg) return null;
  const refs=msg.role==='user'?storedBoardReferences(msg):[];
  const fields=boardReferenceFields(refs);
  const saved = msg.submission;
  if (!saved) {
    const run=refs.length && store.getRun?.(msg.runId);
    const draft=run?.teacherId===teacherId && run.userMessageId===msg.id && run.submissionDraft;
    return draft && refs.every(ref=>citedBoardBlock(draft.board,ref)?.matches)
      ? {...historyData(draft,msg.createdAt),...fields} : null;
  }
  const history = historyData(saved, msg.createdAt);
  Object.assign(history,fields);
  if (history.board) return history;
  const id = capturePath.exec(history.imageUrl)?.[1] || saved?.id;
  const sidecar = id && await historyFromCapture(dataDir, id);
  return sidecar ? {...sidecar, createdAt:history.createdAt || sidecar.createdAt,...fields} : history;
}

// Scan the original array in place. Listing earlier submissions should not
// copy every frozen board or send the entire transcript to the model.
export function submissionIndex(messages, beforeMessageId) {
  const start = beforeMessageId ? messages.findIndex(m=>m.id===beforeMessageId) : messages.length;
  if (start < 0) throw Error('找不到上一批提交的位置，请重新读取本间课堂的历史目录。');
  const items=[];
  for (let i=start-1;i>=0;i--) {
    const m=messages[i];
    if (!m.id || m.role!=='user' || m.source?.kind==='delegation' || !m.submission) continue;
    if (items.length===10) return {items,nextBeforeMessageId:items.at(-1).messageId};
    items.push({messageId:m.id,createdAt:m.createdAt,text:String(m.text||'').slice(0,200)});
  }
  return {items};
}

function extend(bounds,left,top,right=left,bottom=top) {
  if (!bounds) return {left,top,right,bottom};
  bounds.left=Math.min(bounds.left,left);
  bounds.top=Math.min(bounds.top,top);
  bounds.right=Math.max(bounds.right,right);
  bounds.bottom=Math.max(bounds.bottom,bottom);
  return bounds;
}

const short = (value,max) => {
  const text=String(value??'');
  return text.length<=max ? text : text.slice(0,max-1)+'…';
};
const kindOf = block => block.widget ? 'widget' : block.type;
const blockName = block => ({id:block.id,type:kindOf(block),title:short(block.title||block.widget?.title,100),role:block.boardRole,placedBy:block.placedBy??'unknown'});
const pageName = page => ({id:page.id,title:short(page.title,100),blocks:page.blocks?.length??0,strokes:page.ink?.length??0,notes:page.notes?.length??0,...(page.teacherAppendOnly && {teacherAppendOnly:true})});
const sizeOf = value => JSON.stringify(value).length;

export function citedBoardBlock(board,ref) {
  if (!Array.isArray(board?.pages)) return;
  const pages=board.pages.filter(page=>page?.id===ref.pageId), page=pages[0];
  if (pages.length!==1 || !Array.isArray(page.blocks)) return;
  const blocks=page.blocks.filter(block=>block?.id===ref.blockId), block=blocks[0];
  const source=blocks.length===1 && boardReferenceSource(block);
  if (!source) return;
  const sourceHash=createHash('sha256').update(JSON.stringify(source)).digest('hex');
  return {page,block,source,matches:sourceHash===ref.sourceHash};
}

const invalidBoardReference=()=>Object.assign(Error('请在当前私教黑板上重新选择要引用的步骤。'),{status:422,code:'BOARD_REFERENCE_INVALID'});

export function resolveBoardReferences(teacher,board,input) {
  if(input.boardReferences!==undefined && (!Array.isArray(input.boardReferences) ||
     !input.boardReferences.length || input.boardReference!=null))
    throw invalidBoardReference();
  const refs=storedBoardReferences(input).map(ref=>resolveBoardReference(teacher,board,ref));
  return [...new Map(refs.map(ref=>[boardReferenceKey(ref),ref])).values()];
}

function resolveBoardReference(teacher,board,ref) {
  const id=value=>typeof value==='string' && value.length>0 && value.length<=250;
  const formula=ref?.formula, passage=ref?.passage;
  if (teacher.role!=='tutor' || !id(ref?.pageId) || !id(ref?.blockId) ||
      typeof ref.sourceHash!=='string' || !/^[0-9a-f]{64}$/.test(ref.sourceHash) ||
      formula!==undefined && (!Number.isSafeInteger(formula?.ordinal) || formula.ordinal<1 ||
        typeof formula.tex!=='string' || !formula.tex || formula.tex.length>8000) ||
      passage!==undefined && (formula!==undefined || !Number.isSafeInteger(passage?.start) ||
        !Number.isSafeInteger(passage?.end) || typeof passage.quote!=='string' || !passage.quote || passage.quote.length>MAX_BOARD_PASSAGE)) {
    throw invalidBoardReference();
  }
  const target=citedBoardBlock(board,ref);
  if (!target) throw Object.assign(Error('引用的题页或步骤已移除。问题草稿仍在，可以移除引用或选择另一处。'),
    {status:409,code:'BOARD_REFERENCE_GONE'});
  if (!target.matches) throw Object.assign(Error('引用的步骤已更新。问题草稿仍在，请核对板书后重新引用，或移除引用。'),
    {status:409,code:'BOARD_REFERENCE_CHANGED'});
  const resolvedFormula=formula && boardReferenceFormulas(target.block)[formula.ordinal-1];
  if(formula && resolvedFormula?.tex!==formula.tex)
    throw Object.assign(Error('无法核对所选公式。请重新引用公式或整个步骤。'),{status:409,code:'BOARD_REFERENCE_CHANGED'});
  const resolvedPassage=passage && verifyBoardPassage(target.source,passage);
  if(passage && !resolvedPassage)
    throw Object.assign(Error('无法核对所选文字。问题草稿仍在，请在板书上重新选择。'),{status:409,code:'BOARD_REFERENCE_CHANGED'});
  return {pageId:target.page.id,blockId:target.block.id,sourceHash:ref.sourceHash,
    pageTitle:short(target.page.title,150),blockTitle:short(target.source.title,150),...(resolvedFormula?{formula:resolvedFormula}:{}),
    ...(resolvedPassage?{passage:{start:resolvedPassage.start,end:resolvedPassage.end,quote:resolvedPassage.quote}}:{})};
}

export function boardReferenceEvidence(board,ref,messageId) {
  if (!ref) return;
  const target=citedBoardBlock(board,ref);
  const formula=target && ref.formula && boardReferenceFormulas(target.block)[ref.formula.ordinal-1];
  const passage=target && ref.passage && verifyBoardPassage(target.source,ref.passage);
  if (!target?.matches || ref.formula && formula?.tex!==ref.formula.tex || ref.passage && !passage)
    throw Error('无法核对这条原消息引用的板书步骤，已保留原问题。');
  const {source,block}=target;
  const max=8000;
  return {messageId,pageId:ref.pageId,blockId:ref.blockId,pageTitle:ref.pageTitle,blockTitle:ref.blockTitle,...(formula?{formula}:{}),...(passage?{passage}:{}),
    format:source.type,source:short(source.content,max),
    ...(source.content.length>max?{more:'用 board_read 的 source="submission" 及这组 pageId、blockId 分段读取原文。'}:{})};
}

function excerpt(block) {
  if (block.type==='html') return String(block.html??block.content??'')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,'').replace(/<\/?[a-z][^>]*>/gi,' ').replace(/&lt;/gi,'<').replace(/&gt;/gi,'>').replace(/&amp;/gi,'&').replace(/\s+/g,' ').trim();
  return String(block.markdown??block.content??block.alt??'');
}

// Budget each kind of evidence before serializing, so a long title, program or
// the first page of a lesson cannot cut a student's marked formula in half.
function take(items, budget, limit) {
  const out=[];
  for (const item of items) {
    const cost=sizeOf(item)+1;
    if(cost>budget && out.length)continue;
    out.push(item);
    budget-=cost;
    if(out.length===limit)break;
  }
  return out;
}

function anchorTargets(anchor) {
  return [['submission',anchor?.targets],['drawing',anchor?.drawnTargets]].flatMap(([source,rows])=>
    (rows||[]).map(row=>({source,...row})));
}

function anchorSummary(anchor) {
  if(!anchor)return {status:'unlocated'};
  const target=({source,blockId,kind,ordinal,excerpt})=>({source,blockId,kind,ordinal,excerpt:short(excerpt,270)});
  const all=anchorTargets(anchor), preview=[];
  let bytes=0;
  for(const row of all){
    const item=target(row), cost=sizeOf(item);
    if(bytes+cost>1700)break;
    preview.push(item);
    bytes+=cost;
  }
  return {status:anchor.status,basis:anchor.basis,observedAt:anchor.observedAt,
    targets:preview.filter(row=>row.source==='submission').map(({source,...row})=>row),
    ...(preview.some(row=>row.source==='drawing') && {drawnTargets:preview.filter(row=>row.source==='drawing').map(({source,...row})=>row)}),
    ...(all.length>preview.length && {nextTargetOffset:preview.length,
      next:'用 board_read 的 view=targets 和本标记的 focusMarkId 按 nextTargetOffset 续读落点。'}),
    ...(anchor.moreTargets || anchor.drawnIncomplete ? {incompleteOriginal:true} : {})};
}

function strokeBounds(stroke) {
  let bounds=null;
  for(const point of stroke.points||[]){
    const x=Array.isArray(point)?point[0]:point?.x, y=Array.isArray(point)?point[1]:point?.y;
    if(Number.isFinite(x)&&Number.isFinite(y))bounds=extend(bounds,x,y);
  }
  return bounds;
}
function strokeSummary(stroke,index,bounds=strokeBounds(stroke)){
  const points=stroke.points||[];
  return {id:stroke.id||'ink:'+index,kind:stroke.kind||'pen',author:stroke.author??'unknown',color:stroke.color,bounds,anchor:anchorSummary(stroke.anchor),
    ...(stroke.kind==='arrow' && points.length ? {from:points[0],to:points.at(-1)} : {})};
}
const noteSummary=(note,index)=>({id:note.id||'note:'+index,kind:'note',author:note.author??'unknown',x:note.x,y:note.y,text:short(note.text,460),anchor:anchorSummary(note.anchor)});

function smallValues(value,budget=620,depth=0) {
  if (value===undefined || value===null || typeof value==='number' || typeof value==='boolean')return value;
  if (typeof value==='string')return short(value,Math.min(140,budget));
  if (depth>=3)return '…';
  const entries=Object.entries(value),result=Object.create(null);
  for(const [key,v] of entries) {
    if(budget<36)break;
    const name=short(key,Math.min(70,budget-16)), item=smallValues(v,Math.min(250,budget-name.length-6),depth+1);
    if(item===undefined)continue;
    const used=sizeOf(item)+sizeOf(name)+2;
    if(used>budget)break;
    result[name]=item;budget-=used;
  }
  if(Object.keys(result).length<entries.length)result['…']='其余见该块原文';
  return result;
}

function widgetSummary(block) {
  const state=block.widget?.state??block.state??{};
  const observed=state.observation;
  const result=blockName(block);
  if(Array.isArray(block.widget?.previewCaptions))
    result.previewCaptions=short(block.widget.previewCaptions.slice(0,12).join('\n'),500);
  // Input values and restored application variables alone do not tell us
  // which output was actually displayed on the student's device.
  if(observed) {
    result.observation={status:observed.status||'last-known',controls:smallValues(observed.controls),readouts:smallValues(observed.readouts)};
    if(observed.previous)result.observation.previous={controls:smallValues(observed.previous.controls),readouts:smallValues(observed.previous.readouts)};
  } else {
    result.observation={status:'unavailable'};
    result.savedState=smallValues(state);
  }
  return result;
}

function* lastMarks(page,field,describe) {
  const items=page[field]||[];
  for(let i=items.length-1;i>=0;i--)yield describe(items[i],i);
}

// The board and its focal page come from the same live or frozen source.
// Retain whole items with paging instructions, including on twelve-megabyte boards.
export function teachingBoardEvidence(board,pageId=board?.currentPageId,previousBoard) {
  if(!board?.pages?.length)return;
  const pages=board.pages;
  const page=pages.find(p=>p.id===pageId);
  if(!page)return {version:board.version,missingPageId:pageId,pages:take(pages.map(pageName),1300,12)};
  const blocks=page.blocks||[];
  const position=new Map(blocks.map((b,i)=>[b.id,i+1]));
  const pagePosition=new Map(pages.map((p,i)=>[p.id,i+1]));
  const paperOrder=(a,b)=>a.position-b.position;
  const ink=take(lastMarks(page,'ink',strokeSummary),2000,6);
  const notes=take(lastMarks(page,'notes',noteSummary),1350,4);
  const targeted=new Set([...ink,...notes].flatMap(m=>m.anchor.targets||[]).map(t=>t.blockId));
  const priority=blocks.filter(b=>targeted.has(b.id));
  const widgets=blocks.filter(b=>kindOf(b)==='widget');
  const recentWidgets=[...priority.filter(b=>kindOf(b)==='widget'),...widgets.slice().reverse().filter(b=>!targeted.has(b.id))];
  const neighbors=priority.flatMap(b=>[blocks[position.get(b.id)-2],blocks[position.get(b.id)]]).filter(Boolean);
  const prose=[...priority,...neighbors,...blocks.filter(b=>b.boardRole==='statement'),...blocks.slice().reverse()];
  // Select relevant passages first, then restore paper order. Excerpts in
  // reversed order can invert a proof or the sequence of events in a story.
  const content=take([...new Set(prose)].filter(b=>kindOf(b)!=='widget').map(b=>({...blockName(b),position:position.get(b.id),excerpt:short(excerpt(b),600)})),2250,6).sort(paperOrder);
  const pagesWithMarks=pages.filter(p=>p!==page && (p.ink?.length||p.notes?.length));
  // Sending from another page must not make a fresh annotation disappear.
  // Use stable mark IDs for a comparison only when both submissions exist.
  const previousPages=new Map((previousBoard?.pages||[]).map(p=>[p.id,p]));
  function* markedPages(selected,changesOnly){
    for(const p of selected){
      const before=previousPages.get(p.id);
      const ids=new Set([...(before?.notes||[]),...(before?.ink||[])].map(m=>m.id));
      for(const field of ['notes','ink']){
        const marks=p[field]||[];
        for(let i=marks.length-1;i>=0;i--){
          const mark=marks[i];
          if(!changesOnly || mark.id && !ids.has(mark.id))yield {pageId:p.id,...(field==='notes'?noteSummary(mark,i):strokeSummary(mark,i))};
        }
      }
    }
  }
  const directory=take([...new Set([page,...pagesWithMarks,...pages])].map(p=>({...pageName(p),position:pagePosition.get(p.id)})),1350,12).sort(paperOrder);
  return {version:board.version,page:pageName(page),pageCount:pages.length,pages:directory,ink,notes,
    ...(previousBoard?{addedSinceLastSubmission:take(markedPages([page,...pagesWithMarks],true),1650,5)}:
      pagesWithMarks.length?{otherPageMarks:take(markedPages(pagesWithMarks,false),1450,3)}:{}),widgetCount:widgets.length,
    widgets:take(recentWidgets.map(b=>({...widgetSummary(b),position:position.get(b.id)})),3300,4).sort(paperOrder),content};
}

// Exact points remain in the original submission for replay. Text readers can
// also identify marks by block, target excerpt, and arrow endpoint.
function readingPage(page, inkOffset=0) {
  const strokes=page.ink || [];
  const limit=48, ink=[];
  let inkBounds=null;
  for (const [index,stroke] of strokes.entries()) {
    const bounds=strokeBounds(stroke);
    if (bounds) inkBounds=extend(inkBounds,bounds.left,bounds.top,bounds.right,bounds.bottom);
    if (index>=inkOffset && ink.length<limit) ink.push(strokeSummary(stroke,index,bounds));
  }
  return {...page,ink,inkBounds,inkCount:strokes.length,...(inkOffset+limit<strokes.length ? {nextInkOffset:inkOffset+limit} : {})};
}

function listing(items,offset,describe) {
  const entries=[];
  let length=0;
  for(const item of items.slice(offset,offset+16)){
    const entry=describe(item), size=sizeOf(entry);
    if(entries.length && length+size>13000)break;
    entries.push(entry);length+=size;
  }
  return {total:items.length,entries,...(offset+entries.length<items.length?{nextOffset:offset+entries.length}:{})};
}

const largeRead = 20000;
// In-process only. Image bytes go to DSH's native attachment channel and
// never into a tool result's JSON or a student's durable message.
export const markImageBytes = Symbol('markImageBytes');
export const historicalViewportHash = Symbol('historicalViewportHash');
export async function readTeachingBoard({store,teacher,run,renderSubmittedRegion},args) {
  const {messageId,pageId,blockId,inkOffset,beforeMessageId,focusMarkId,view,offset=0,source=messageId||focusMarkId||view==='state'?'submission':'live'}=args;
  if(focusMarkId!==undefined && (typeof focusMarkId!=='string' || !focusMarkId || source!=='submission' || blockId || view && view!=='targets' || inkOffset!=null || run.delegation))throw Error('要放大一处标记，请指定学生原提交的标记编号及所在页。');
  if(!Number.isSafeInteger(offset)||offset<0 || (args.offset!==undefined && !view&&!blockId))throw Error('offset 用于目录、标记或块原文，须为非负整数。');
  if(view==='labels' && (!pageId || !blockId || args.offset!==undefined || inkOffset!=null))
    throw Error('只读教具文字需指定 pageId 和 blockId。');
  if(view==='state' && (typeof blockId!=='string' || !blockId.trim() || args.offset!==undefined || inkOffset!=null))
    throw Error('读教具状态请指定 blockId，可指定 pageId，无需填写偏移量。');
  if(view==='targets' && !focusMarkId)throw Error('续读落点请指定原提交的 focusMarkId。');
  if(view && !['labels','state','targets'].includes(view) && (!['pages','blocks','marks'].includes(view) || blockId || inkOffset!=null || view==='pages'&&pageId))throw Error('请分别读取目录、指定页的块或标记、或某个块的原文。');
  if (source==='history') {
    if (messageId || pageId || blockId || view || inkOffset!=null) throw Error('查询历史目录时只需 source 和可选的 beforeMessageId。');
    return store.listBoardSubmissions(teacher.id,beforeMessageId);
  }
  if (!['live','submission'].includes(source) || beforeMessageId || (messageId!==undefined && (!messageId || source!=='submission'))) throw Error('用本间课堂的学生原消息 messageId 读取提交；查询目录用 source=history。');
  if (inkOffset!=null && (source!=='submission' || !pageId || blockId || !Number.isSafeInteger(inkOffset) || inkOffset<0)) throw Error('继续查看提交中的笔迹时，请指定同一页 pageId 和非负整数 inkOffset。');
  let board, boardImages, reference={}, stateReference;
  if (source==='submission') {
    const id=messageId || run.userMessageId;
    const thisTurn=!messageId && !run.delegation && (!run.teacherId || run.teacherId===teacher.id) && run.submission?.board;
    const saved=thisTurn ? historyData(run.submission) : id && await historyFromMessage(store,store.dataDir,teacher.id,id,{studentOnly:true});
    if (!saved) throw Error('未找到本间课堂这条学生消息的板书提交。');
    board=saved.board;
    boardImages=saved.boardImages;
    reference={source,messageId:id,submittedPageId:saved.pageId,viewport:saved.viewport,captureScale:saved.captureScale,imageUrl:saved.imageUrl,
      [historicalViewportHash]:saved.imageSha256,...(saved.snapshotWidgetMismatches?.length?{snapshotWidgetMismatches:saved.snapshotWidgetMismatches}:{})};
    if (view==='state') {
      const submittedAt=id && store.getMessage?.(teacher.id,id)?.createdAt;
      stateReference={view,source,blockId,messageId:id,
        ...(submittedAt?{submittedAt}:saved.createdAt?{recordedAt:saved.createdAt}:{})};
    }
    if (!board) return {...(stateReference?{...stateReference,pageId:pageId||saved.pageId}:reference),availability:saved.imageUrl?'image-only':'unavailable'};
  } else {
    board=store.getBoard(teacher.id);
    if (view==='state') stateReference={view,source,blockId,readAt:new Date().toISOString(),
      ...(board.updatedAt?{savedBoardUpdatedAt:board.updatedAt}:{})};
  }
  const focus=reference.submittedPageId || board.currentPageId;
  if(focusMarkId){
    const page=board.pages.find(p=>p.id===(pageId||focus));
    if(!page)throw Error('原提交中没有这张题页。');
    const stroke=page.ink?.find((mark,i)=>(mark.id??'ink:'+i)===focusMarkId);
    const note=page.notes?.find((mark,i)=>(mark.id??'note:'+i)===focusMarkId);
    if(!stroke && !note)throw Error('原提交的指定页没有这处标记，可用 view=marks 核对编号。');
    if(view==='targets'){
      const anchor=(stroke??note).anchor;
      const all=anchorTargets(anchor), entries=[];
      let bytes=0;
      for(const row of all.slice(offset)){
        const size=sizeOf(row);
        if(entries.length && bytes+size>13000)break;
        entries.push(row);
        bytes+=size;
      }
      return {...reference,pageId:page.id,focusMarkId,entries,total:all.length,
        ...(offset+entries.length<all.length && {nextOffset:offset+entries.length}),
        ...(anchor?.moreTargets || anchor?.drawnIncomplete ? {incompleteOriginal:true} : {})};
    }
    const bounds=stroke?strokeBounds(stroke):{left:note.x,top:note.y,right:note.x,bottom:note.y};
    const mark=stroke?strokeSummary(stroke,page.ink.indexOf(stroke)):noteSummary(note,page.notes.indexOf(note));
    const result={...reference,pageId:page.id,focusMarkId,mark,regionImage:'unavailable'};
    if(!renderSubmittedRegion || !bounds || !Object.values(bounds).every(Number.isFinite))return result;
    try {
      const image=await renderSubmittedRegion(page,bounds,boardImages);
      return {...result,regionImage:'reconstructed',region:image.region,[markImageBytes]:image.bytes};
    } catch(error) {
      if(error.code!=='RETRY_EVIDENCE_UNAVAILABLE')throw error;
      return {...result,regionImageError:error.message};
    }
  }
  const scope={...reference,version:board.version,currentPageId:focus};
  if(view==='pages')return {...scope,...listing(board.pages,offset,pageName)};
  const page=board.pages.find(p=>p.id===(pageId||focus));
  if (!page) throw Error('找不到指定的板书页。');
  if(view==='blocks')return {...scope,pageId:page.id,...listing(page.blocks||[],offset,b=>
    kindOf(b)==='widget'?widgetSummary(b):{...blockName(b),excerpt:short(excerpt(b),300)})};
  if(view==='marks') {
    const notes=page.notes||[], ink=page.ink||[], total=notes.length+ink.length;
    const entries=[];
    let length=0;
    for(let i=offset; i<total && entries.length<24; i++) {
      const mark=i<notes.length?noteSummary(notes[i],i):strokeSummary(ink[i-notes.length],i-notes.length);
      const size=sizeOf(mark);
      if(entries.length && length+size>13000)break;
      entries.push(mark);length+=size;
    }
    return {...scope,pageId:page.id,total,entries,...(offset+entries.length<total?{nextOffset:offset+entries.length}:{})};
  }
  if(!blockId) {
    const result=pageId ? {...reference,pageId:page.id,page:source==='live'?page:readingPage(page,inkOffset)} :
      source==='live'?board:{...board,...reference,currentPageId:focus,pages:board.pages.map(p=>readingPage(p))};
    if(sizeOf(result)<=largeRead)return result;
    return {...scope,evidence:teachingBoardEvidence(board,page.id),next:'用 view=pages 翻页目录，view=blocks 或 marks 按 pageId 和 offset 读块或标记，再指定 blockId 读原文。'};
  }
  const block=page.blocks?.find(b=>b.id===blockId);
  if (!block) throw Error('该板书页没有这个内容块。');
  if(view==='state'){
    if(kindOf(block)!=='widget')throw Error('读教具状态需要选中教具块。');
    const {id,type,title,observation}=widgetSummary(block);
    return {...stateReference,pageId:page.id,version:board.version,widget:{id,type,title,observation}};
  }
  const labels=block.widget?{editableLabels:editableWidgetLabels(block)}:{};
  if(view==='labels'){
    if(!block.widget)throw Error('这个内容块不是教具。');
    return {...scope,pageId:page.id,blockId,...labels,next:'用 board_widget 传本页本块和 labelEdits 数组；每项填 field 和新的 to。原有绘图与控件会保留，写入回执给出预览中的实际标注和读数。'};
  }
  const sourceText=JSON.stringify(block);
  if(args.offset===undefined && sourceText.length<=largeRead)return {...reference,pageId:page.id,title:page.title,teacherAppendOnly:page.teacherAppendOnly===true,block,...labels};
  const chunk=sourceText.slice(offset,offset+12000);
  return {...scope,pageId:page.id,blockId,teacherAppendOnly:page.teacherAppendOnly===true,...labels,...(kindOf(block)==='widget'?{widget:widgetSummary(block)}:{}),format:'json',offset,total:sourceText.length,content:chunk,
    ...(offset+chunk.length<sourceText.length?{nextOffset:offset+chunk.length}:{})};
}
