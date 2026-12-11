import {parse} from 'parse5';

// These are the static text slots authored by graphDocument. Keep every byte
// outside the chosen slots, including the graph program and its saved controls.
function graphLabelSlots(html) {
  const slots=new Map();
  const nodes=[parse(html,{sourceCodeLocationInfo:true})];
  while(nodes.length){
    const node=nodes.pop();
    const classes=node.attrs?.find(attr=>attr.name==='class')?.value.split(/\s+/)??[];
    let field;
    if(node.tagName==='p' && classes.includes('graph-instruction'))field='instruction';
    if(node.tagName==='p' && classes.includes('horizontal-axis') && classes.includes('axis-label'))field='xLabel';
    if(node.tagName==='span' && classes.includes('axis-label'))field='yLabel';
    const location=node.sourceCodeLocation;
    if(field){
      const textOnly=node.childNodes.every(child=>child.nodeName==='#text');
      const slot=textOnly && location?.startTag && location?.endTag
        ? {value:node.childNodes.map(child=>child.value).join(''),start:location.startTag.endOffset,end:location.endTag.startOffset}
        : null;
      slots.set(field,slots.has(field)?null:slot);
    }
    for(const child of node.childNodes??[])nodes.push(child);
  }
  return slots;
}

function slotsFor(block){
  const slots=block.widget?.kind==='jsxgraph' && typeof block.widget.html==='string'
    ? graphLabelSlots(block.widget.html) : new Map();
  slots.set('title',{value:block.title??block.widget?.title??''});
  return slots;
}

export function editableWidgetLabels(block){
  return Object.fromEntries([...slotsFor(block)].filter(([,slot])=>slot).map(([field,slot])=>[field,slot.value]));
}

export function reviseWidgetLabels(original,edits){
  if(!original?.widget)throw Error('请用 board_read 找到已有教具的 pageId 和 blockId。');
  if(!Array.isArray(edits) || !edits.length)throw Error('请选择要订正的教具标注。');
  const slots=slotsFor(original);
  const block={...original,widget:{...original.widget}};
  const replacements=[];
  for(const edit of edits){
    const slot=slots.get(edit?.field);
    if(!slot)throw Error('教具标注不存在或重复。请用 board_read 读取该块的 editableLabels。');
    if(typeof edit.to!=='string' || !edit.to.trim())
      throw Error('新的教具标注不能为空。');
    slots.delete(edit.field);
    if(edit.field==='title'){
      block.title=edit.to;
      if(block.widget.title===slot.value)block.widget.title=edit.to;
    }else{
      const value=edit.to.replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'})[c]);
      replacements.push({...slot,value});
    }
  }
  for(const {start,end,value} of replacements.sort((a,b)=>b.start-a.start)){
    const html=block.widget.html;
    block.widget.html=html.slice(0,start)+value+html.slice(end);
  }
  return block;
}
