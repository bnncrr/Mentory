// Authored input for the board_widget regression, with independently checked cost identities.
export const costCurves = {
  kind:'jsxgraph',title:'短期成本曲线',instruction:'改变固定成本或曲率，观察两处交点。移动观察产量，比较三种成本。',
  formula:String.raw`TC(q)=F+q\big[10+k(q-4)^2\big],\quad 1\leq q\leq 8`,
  xLabel:'产量 q（件）',yLabel:'成本（元 / 件）',equalUnits:false,boundingBox:[-0.45,42,8.75,-3],
  scene:`const fixed=parameter('fixed','固定成本 F（元）',{min:0,max:24,value:16,step:1});
const k=parameter('curvature','曲率 k',{min:0.15,max:0.35,value:0.25,step:0.01});
const q=parameter('quantity','观察产量 q（件）',{min:1,max:8,value:5,step:0.1});
const avgVar=x=>10+k()*(x-4)**2;
const avg=x=>avgVar(x)+fixed()/x;
const marginal=x=>10+k()*(x-4)*(3*x-4);
curve('MC 边际成本',marginal,[1,8]);
curve('AC 平均成本',avg,[1,8]);
curve('AVC 平均可变成本',avgVar,[1,8]);
const acMinimum=()=>{
  let lo=4,hi=8;
  for(let i=0;i<36;i++){const mid=(lo+hi)/2;if(2*k()*(mid-4)*mid*mid<fixed())lo=mid;else hi=mid;}
  return (lo+hi)/2;
};
board.create('segment',[[()=>q(),0],[()=>q(),()=>Math.max(avg(q()),marginal(q()),avgVar(q()))]],{strokeColor:'#8895aa',strokeWidth:1.5,dash:2,highlight:false,fixed:true});
for(const [fn,color] of [[marginal,'#4c5baa'],[avg,'#27796d'],[avgVar,'#b45e2e']]){
  board.create('point',[()=>q(),()=>fn(q())],{name:'',withLabel:false,fixed:true,size:3,strokeWidth:1.7,strokeColor:color,fillColor:'#fff',highlight:false});
}
board.create('point',[4,10],{name:'AVC 最低点',fixed:true,face:'o',size:3.3,strokeColor:'#b45e2e',fillColor:'#b45e2e',label:{offset:[-76,-19],fontSize:15,strokeColor:'#97502a'},highlight:false});
board.create('point',[()=>acMinimum(),()=>avg(acMinimum())],{name:'AC 最低点',fixed:true,face:'diamond',size:4.8,strokeColor:'#27796d',fillColor:'#27796d',label:{offset:[8,14],fontSize:15,strokeColor:'#256f64'},highlight:false});
readout('MC',()=>marginal(q()).toFixed(2),{series:'MC 边际成本'});
readout('AC',()=>avg(q()).toFixed(2),{series:'AC 平均成本'});
readout('AVC',()=>avgVar(q()).toFixed(2),{series:'AVC 平均可变成本'});
readout('AC 最低点产量',()=>acMinimum().toFixed(2)+' 件');
readout('观察',()=>{
  const gap=marginal(q())-avg(q());
  const local=Math.abs(gap)<0.005?'此时 MC 与 AC 几乎相等，平均成本接近最低点。':gap>0?'此时 MC 高于 AC，再增加一点产量会抬高平均成本。':'此时 MC 低于 AC，再增加一点产量会拉低平均成本。';
  return (fixed()===0?'固定成本为零，AC 与 AVC 重合。':'')+local;
},{note:true});`,
};
