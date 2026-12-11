import {parse,parseFragment,serialize} from 'parse5';
import factory from 'markdown-it';
import katex from 'katex';
import {boardPassageProjection,validBoardPassage} from '../public/board-passage.js';
import {hasInlineMarkdown,isolateMath,renderInlineMath,renderMarkdown} from '../public/markdown.js';
import {escapeHtml} from '../public/text-utils.js';

const renderOptions={factory,katex};
const tree={
  tag:node=>node.tagName,
  text:node=>node.nodeName==='#text'?node.value:'',
  attr:(node,name)=>node.attrs?.find(attr=>attr.name===name)?.value??null,
  children:node=>node.childNodes||[],
};
const removed=new Set(['script','style','iframe','object','embed','form','base','link','meta']);
const mathOpaque=new Set(['pre','code','kbd','samp','textarea','select','svg','math']);
const renderedMathClasses=new Set(['katex','mindalong-math','math-pending','math-invalid']);
function typesetHtml(node,insideLink=false) {
  node.childNodes=tree.children(node).flatMap(child=>{
    if(removed.has(child.tagName))return [];
    if (child.nodeName==='#text'){
      const text=child.value;
      if(hasInlineMarkdown(text)){
        return parseFragment(renderMarkdown(text,{...renderOptions,inline:true,allowBarePowers:!insideLink})).childNodes;
      }
      const html=renderInlineMath(text,renderOptions);
      if(html!==null)return parseFragment(html).childNodes;
      return [child];
    }
    const style=child.attrs?.find(attr=>attr.name==='style');
    if(style && /url\(|expression\(|position\s*:\s*(?:fixed|absolute|sticky)/i.test(style.value))
      child.attrs=child.attrs.filter(attr=>attr!==style);
    const classes=(tree.attr(child,'class')||'').split(/\s+/);
    if(!mathOpaque.has(child.tagName)&&!classes.some(name=>renderedMathClasses.has(name))&&
       tree.attr(child,'contenteditable')!=='true'&&tree.attr(child,'data-lesson-inline')===null)
      typesetHtml(child,insideLink||child.tagName==='a');
    return [child];
  });
  return node;
}

function htmlBody(content) {
  // Match the board HTML path, shielding complete math from HTML parsing.
  const isolated=isolateMath(content);
  const body=parse(isolated.text).childNodes.find(node=>node.tagName==='html').childNodes.find(node=>node.tagName==='body');
  let html=serialize(body);
  for(const {token,raw} of isolated.formulas){
    const decoded=parseFragment(raw.replaceAll('<','&lt;').replaceAll('>','&gt;')).childNodes[0]?.value||raw;
    html=html.replaceAll(token,()=>escapeHtml(decoded));
  }
  return typesetHtml(parseFragment(html));
}

export function verifyBoardPassage(source,passage) {
  const title=typesetHtml({childNodes:[{nodeName:'#text',value:source.title}]});
  const content=source.type==='markdown'?parseFragment(renderMarkdown(source.content,renderOptions)):htmlBody(source.content);
  const projection=boardPassageProjection([title,content],tree);
  const selected=validBoardPassage(projection,passage);
  if(selected?.quote!==passage.quote)return null;
  return {
    ...selected,
    before:projection.text.slice(Math.max(projection.boundaries.findLast(offset=>offset<=selected.start)??0,selected.start-360),selected.start),
    after:projection.text.slice(selected.end,Math.min(projection.boundaries.find(offset=>offset>=selected.end)??projection.text.length,selected.end+360)),
  };
}
