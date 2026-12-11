export function strokePath(stroke) {
  const pts=stroke.points || [];
  if (!pts.length) return '';
  const path=pts.map(([x,y],i)=>(i?'L':'M')+x+' '+y).join(' ');
  if(pts.length===1)return path+'l0.01 0';
  if(stroke.kind!=='arrow')return path;
  const [a,b]=pts[0],[x,y]=pts.at(-1),dx=x-a,dy=y-b,length=Math.hypot(dx,dy);
  if(length<1)return path;
  const head=Math.min(18,length*.38),bx=x-head*dx/length,by=y-head*dy/length,wing=head*.52;
  return path+' M'+(bx+wing*dy/length)+' '+(by-wing*dx/length)+'L'+x+' '+y+'L'+(bx-wing*dy/length)+' '+(by+wing*dx/length);
}
export function hitsStroke(stroke,[x,y],radius) {
  return stroke.points.some(([bx,by],i,points)=>{
    const [ax,ay]=points[i-1] || points[0],dx=bx-ax,dy=by-ay;
    const t=Math.max(0,Math.min(1,((x-ax)*dx+(y-ay)*dy)/(dx*dx+dy*dy||1)));
    return Math.hypot(x-ax-t*dx,y-ay-t*dy)<=radius;
  });
}
