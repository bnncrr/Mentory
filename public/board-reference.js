import {isolateMath} from './markdown.js';
import {decodeHtmlEntities} from './text-utils.js';

export function storedBoardReferences(message) {
  return Array.isArray(message?.boardReferences) ? message.boardReferences :
    message?.boardReference!=null ? [message.boardReference] : [];
}
export function boardReferenceFields(references) {
  if(references.length>1)return {boardReferences:references};
  return references.length?{boardReference:references[0]}:{};
}
export const boardReferenceKey=({pageId,blockId,sourceHash,formula,passage})=>
  JSON.stringify([pageId,blockId,sourceHash,formula?.ordinal,passage?.start,passage?.end]);

export function boardReferenceSource(block) {
  if (!block || block.widget || block.placedBy === 'student' || !['markdown','html'].includes(block.type)) return null;
  const content = block[block.type] || block.content;
  if (typeof content !== 'string' || !content.trim()) return null;
  return {type:block.type,title:String(block.title || ''),content};
}

export function boardReferenceFormulas(block) {
  const source=boardReferenceSource(block);
  if (!source?.content.includes('$') && !source?.content.includes('\\')) return [];
  return isolateMath(source.content).formulas
    .filter(formula=>formula.display&&!formula.invalid&&formula.tex.trim())
    .map(({tex},index)=>({ordinal:index+1,tex:tex.replace(/\r\n?/g,'\n').trim()}));
}

export function boardReferenceFormulaTargets(block,wrap) {
  const formulas=boardReferenceFormulas(block);
  if (!formulas.length) return [];
  const elements=[...wrap.querySelectorAll('.board-prose .mindalong-math-display[data-tex]')];
  const text=formula=>block.type==='html' ? decodeHtmlEntities(formula.tex).trim() : formula.tex;
  const source=formulas.map(text);
  const rendered=elements.map(element=>element.dataset.tex.trim());
  const sameOrder=source.length===rendered.length && source.every((tex,index)=>tex===rendered[index]);
  // A formula hidden in markup or rejected during rendering can change the
  // visible order. Match by exact text only when both occurrences are unique.
  return elements.flatMap((element,index)=>{
    const tex=rendered[index],at=sameOrder ? index : source.indexOf(tex);
    if(at<0 || !sameOrder && (source.lastIndexOf(tex)!==at || rendered.lastIndexOf(tex)!==index || rendered.indexOf(tex)!==index))
      return [];
    const formula=formulas[at];
    return formula.tex.length<=8000 ? [{element,formula}] : [];
  });
}

export async function boardReferenceHash(block) {
  const source = boardReferenceSource(block);
  if (!source) return null;
  const bytes = new TextEncoder().encode(JSON.stringify(source));
  const digest = await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');
}
