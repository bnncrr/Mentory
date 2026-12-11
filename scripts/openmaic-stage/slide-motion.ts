import {useLayoutEffect,useRef} from 'react';

const transitionFrames={
  fade:{opacity:0},
  slideX:{translate:'8% 0',opacity:0},slideY:{translate:'0 8%',opacity:0},
  slideX3D:{transform:'perspective(900px) rotateY(12deg)',opacity:0},
  slideY3D:{transform:'perspective(900px) rotateX(12deg)',opacity:0},
  rotate:{rotate:'-4deg',opacity:0},scaleX:{scale:'0.92 1',opacity:0},
  scaleY:{scale:'1 0.92',opacity:0},scale:{scale:.94,opacity:0},scaleReverse:{scale:1.05,opacity:0},
};

function effectFrames(effect){
  const name=effect.toLowerCase();
  if(/zoom|scale/.test(name))return {opacity:0,scale:.88};
  if(/left/.test(name))return {opacity:0,translate:'-26px 0'};
  if(/right/.test(name))return {opacity:0,translate:'26px 0'};
  if(/up|top/.test(name))return {opacity:0,translate:'0 26px'};
  if(/down|bottom/.test(name))return {opacity:0,translate:'0 -26px'};
  return {opacity:0};
}

export function useSlideMotion(scene,enabled){
  const ref=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    const surface=ref.current;
    const canvas=scene?.content?.canvas;
    if(!surface || !enabled || !canvas)return;
    const motion=canvas.animations??[];
    const reduced=matchMedia('(prefers-reduced-motion: reduce)').matches;
    const duration=ms=>reduced?1:ms;
    const effects=new Set<Animation>();
    const run=(target,frames,ms,fill:FillMode='none')=>{
      const animation=target.animate(frames,{duration:duration(ms),easing:'ease-out',fill});
      effects.add(animation);
      return animation.finished.catch(()=>{});
    };
    const style=canvas.turningMode==='random'?['fade','slideX','slideY','scale'][scene.id.length%4]:canvas.turningMode;
    if(transitionFrames[style])void run(surface,[transitionFrames[style],{}],280);
    const targets=new Map();
    for(const item of motion){
      const target=surface.querySelector('[data-maic-element-id="'+CSS.escape(item.elId)+'"]');
      if(target)targets.set(item.id,target);
      if(target && item.type==='in' && !motion.some(previous=>previous===item?false:
        previous.elId===item.elId && motion.indexOf(previous)<motion.indexOf(item)))target.style.opacity='0';
    }
    let cursor=0,stopped=false,playing=false;
    async function group(){
      if(stopped || playing || cursor>=motion.length)return;
      playing=true;
      const batch=[motion[cursor++]];
      while(motion[cursor]?.trigger==='meantime')batch.push(motion[cursor++]);
      await Promise.all(batch.map(item=>{
        const target=targets.get(item.id);
        if(!target)return;
        const effect=effectFrames(item.effect);
        const normal={opacity:1,translate:'0 0',scale:1};
        if(item.type==='in')target.style.opacity='';
        const frames=item.type==='in'?[effect,normal]:item.type==='out'?[normal,effect]:
          [normal,{opacity:1,scale:1.035},normal];
        return run(target,frames,item.duration,item.type==='out'?'forwards':'none');
      }));
      playing=false;
      if(motion[cursor]?.trigger==='auto')void group();
    }
    const trigger=event=>{
      if(playing || motion[cursor]?.trigger!=='click' || event.target.closest('button,a,input,video,textarea,[role="button"]'))return;
      if(event.type==='keydown' && event.key!=='Enter')return;
      event.preventDefault();
      event.stopPropagation();
      void group();
    };
    if(motion[0]?.trigger==='click')surface.tabIndex=0;
    surface.addEventListener('click',trigger,true);
    surface.addEventListener('keydown',trigger,true);
    if(motion[0] && motion[0].trigger!=='click')void group();
    return ()=>{
      stopped=true;
      surface.removeAttribute('tabindex');
      surface.removeEventListener('click',trigger,true);
      surface.removeEventListener('keydown',trigger,true);
      for(const target of targets.values())target.style.opacity='';
      for(const animation of effects)animation.cancel();
    };
  },[scene?.id,scene?.content?.canvas,enabled]);
  return ref;
}
