const contentTypes=new Set(['text','latex','code','table','chart','image','video']);
const tolerance=0.5;

function contentBoxes(elements) {
  return elements.flatMap(element=>{
    const {type,left,top,width,height,rotate=0}=element ?? {};
    if(!contentTypes.has(type) || width<=0 || height<=0 ||
      ![left,top,width,height,rotate].every(Number.isFinite))return [];
    const radians=rotate*Math.PI/180;
    const cos=Math.abs(Math.cos(radians)), sin=Math.abs(Math.sin(radians));
    const tableMinimum=type==='table' && Array.isArray(element.data) && element.data.length<=41 && Number.isFinite(element.cellMinHeight)
      ? element.data.reduce((sum,_,row)=>{
          const minimum=element.rowHeights?.[row];
          return sum+(Number.isFinite(minimum)?minimum:element.cellMinHeight);
        },element.caption?Math.min(32,height/3):0) : 0;
    const extra=Math.max(0,tableMinimum-height);
    const w=width*cos+(height+extra)*sin, h=width*sin+(height+extra)*cos;
    return [{element,left:left+(width-w-Math.sin(radians)*extra)/2,
      top:top+(height-h+Math.cos(radians)*extra)/2,width:w,height:h}];
  });
}

const sharedWidth=(a,b)=>Math.min(a.left+a.width,b.left+b.width)-Math.max(a.left,b.left)>tolerance;

function firstCollision(boxes) {
  for(const [index,box] of boxes.entries()){
    for(let next=index+1;next<boxes.length;next++){
      const other=boxes[next];
      if(sharedWidth(box,other) &&
        Math.min(box.top+box.height,other.top+other.height)-Math.max(box.top,other.top)>tolerance)
        return [box.element.id,other.element.id];
    }
  }
}

// Shapes may form intentional backgrounds, marks or diagrams under teaching content.
export function slideCollision(canvas) {
  return firstCollision(contentBoxes(canvas.elements));
}

function pack(boxes,height,gap,edge) {
  const forward=boxes.map((box,index)=>{
    let top=Math.max(edge,box.top);
    for(let above=0;above<index;above++){
      const previous=boxes[above];
      if(sharedWidth(box,previous))top=Math.max(top,previous.placed+previous.height+gap);
    }
    box.placed=top;
    return top;
  });

  // Reuse spare space above the affected area before growing the paper.
  if(boxes.every(box=>box.placed+box.height<=height-edge))return true;
  for(let index=boxes.length-1;index>=0;index--){
    const box=boxes[index];
    let bottom=height-edge;
    for(let below=index+1;below<boxes.length;below++){
      const next=boxes[below];
      if(sharedWidth(box,next))bottom=Math.min(bottom,next.placed-gap);
    }
    box.placed=Math.min(box.placed,bottom-box.height);
  }
  if(boxes.every(box=>box.placed>=edge))return true;
  boxes.forEach((box,index)=>{box.placed=forward[index];});
  return false;
}

export function reflowSlideCanvas(canvas) {
  const boxes=contentBoxes(canvas.elements);
  const height=canvas.viewportSize*canvas.viewportRatio;
  if(!firstCollision(boxes)){
    const bottom=Math.max(0,...boxes.map(box=>box.top+box.height));
    if(bottom>height+tolerance)return {...canvas,viewportRatio:(bottom+2)/canvas.viewportSize};
    return canvas;
  }
  // Stable ordering also preserves the author's reading order for equal tops.
  boxes.sort((a,b)=>a.top-b.top);
  if(!pack(boxes,height,10,8))pack(boxes,height,4,2);
  const placements=new Map(boxes.map(box=>[box.element,box.element.top+box.placed-box.top]));
  const nextHeight=Math.max(height,...boxes.map(box=>box.placed+box.height+2));
  return {...canvas,viewportRatio:nextHeight/canvas.viewportSize,
    elements:canvas.elements.map(element=>{
      const top=placements.get(element);
      return top===undefined || top===element.top ? element : {...element,top};
    })};
}

export function classroomForDisplay(classroom) {
  if(!Array.isArray(classroom?.scenes))return classroom;
  let changed=false;
  const scenes=classroom.scenes.map(scene=>{
    if(scene?.type!=='slide' || !Array.isArray(scene.content?.canvas?.elements))return scene;
    const {canvas}=scene.content;
    const arranged=reflowSlideCanvas(canvas);
    // A repaired layout can be saved as a new version. Derive scrolling again on reopen.
    const scrollable=arranged.viewportRatio>Math.min(9/16,canvas.viewportRatio);
    if(arranged===canvas && !scrollable)return scene;
    changed=true;
    return {...scene,content:{...scene.content,canvas:{
      ...arranged,...(scrollable && {layoutScrollable:true}),
    }}};
  });
  return changed ? {...classroom,scenes} : classroom;
}

const near=(x,y,a,b)=>Math.hypot(x-a,y-b)<=1;
const numberPair=/([+-]?(?:\d+\.?\d*|\.\d+))\s*[, ]\s*([+-]?(?:\d+\.?\d*|\.\d+))/g;

function arrowHead(element) {
  if(element.type!=='shape' || element.fill!=='none' && element.strokeWidth===0 ||
     element.rotate || !element.width || !element.height ||
     !/^\s*M[^A-Za-z]+L[^A-Za-z]+M[^A-Za-z]+L[^A-Za-z]+L[^A-Za-z]+\s*$/.test(element.path??''))return;
  const points=[...element.path.matchAll(numberPair)].map(match=>[Number(match[1]),Number(match[2])]);
  if(points.length!==5)return;
  const [start,tip,wing1,center,wing2]=points;
  if(!near(...tip,...center))return;
  const dx=tip[0]-start[0],dy=tip[1]-start[1], length=Math.hypot(dx,dy);
  if(length<8)return;
  const vector=wing=>[wing[0]-tip[0],wing[1]-tip[1]];
  const [ux,uy]=vector(wing1),[vx,vy]=vector(wing2);
  if(dx*ux+dy*uy>=0 || dx*vx+dy*vy>=0 || (dx*uy-dy*ux)*(dx*vy-dy*vx)>=0)return;
  const [width,height]=element.viewBox??[];
  if(!(width>0 && height>0))return;
  return {x:element.left+tip[0]*element.width/width,y:element.top+tip[1]*element.height/height,
    dx:dx*element.width/width,dy:dy*element.height/height};
}

// Text elements often span a layout column even when their visible label
// occupies only its first few characters. Empty parts are not arrow targets.
function visibleTargetBox(element){
  if(element.type!=='text' || element.rotate || !element.content)return element;
  const lines=element.content.replace(/<(?:br\b[^>]*|\/(?:p|li|div))>/gi,'\n')
    .replace(/<[^>]+>/g,'').replace(/&(?:#\d+|#x[0-9a-f]+|[a-z]+);/gi,'x').split('\n');
  const font=Math.max(18,...Array.from(element.content.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/gi),m=>Number(m[1])));
  const lineWidth=Math.max(1,...lines.map(line=>[...line.trim()].reduce((width,char)=>
    width+(/[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(char)?1:.7),0)))*font;
  const width=Math.min(element.width,lineWidth+font);
  const align=element.content.match(/text-align\s*:\s*(center|right)/i)?.[1];
  const left=element.left+(align==='right'?element.width-width:align==='center'?(element.width-width)/2:0);
  return {...element,left,width};
}

export function orphanSlideArrows(canvas){
  const width=canvas.viewportSize;
  return canvas.elements.filter(element=>{
    const tip=arrowHead(element);
    if(!tip)return false;
    const length=Math.hypot(tip.dx,tip.dy),reach=Math.min(width*.13,length*2);
    return !canvas.elements.some(target=>{
      if(target===element || target.type==='shape' && target.fill==='none')return false;
      const box=visibleTargetBox(target);
      for(let step=0;step<=12;step++){
        const distance=reach*step/12;
        const x=tip.x+tip.dx/length*distance,y=tip.y+tip.dy/length*distance;
        if(x>=box.left-3 && x<=box.left+box.width+3 &&
          y>=box.top-3 && y<=box.top+box.height+3)return true;
      }
      return false;
    });
  }).map(element=>element.id);
}

export function slideOverflow(canvas){
  const width=canvas.viewportSize,height=width*canvas.viewportRatio;
  return contentBoxes(canvas.elements).find(box=>
    box.left<-.5 || box.top<-.5 || box.left+box.width>width+.5 || box.top+box.height>height+.5)?.element.id;
}
