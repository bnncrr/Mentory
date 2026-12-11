const byId = id => document.getElementById(id);
const val = id => Number(byId(id).value);
const text = (id,value) => { byId(id).textContent=String(value); };
const clamp = (value,min,max) => Math.min(max,Math.max(min,value));
const fmt = (value,places=2) => Number(value).toFixed(places);
const money = value => new Intl.NumberFormat('zh-CN').format(value);
function plotPath(points) {
  return points.map(([x,y],i)=>(i?'L':'M')+fmt(x)+' '+fmt(y)).join(' ');
}
function sequence(count,point) {
  return Array.from({length:count+1},(_,i)=>point(i/count));
}
function seg(x1,y1,x2,y2,style='') {
  return '<line x1="'+x1+'" y1="'+y1+'" x2="'+x2+'" y2="'+y2+'" '+style+'/>';
}
function txt(x,y,content,style='') {
  return '<text x="'+x+'" y="'+y+'" '+style+'>'+content+'</text>';
}
function point(x,y,r,style) {
  return '<circle cx="'+x+'" cy="'+y+'" r="'+r+'" '+style+'/>';
}
function pathLine(points,style) {
  return '<path d="'+plotPath(points)+'" '+style+'/>';
}
function writeState(readouts) {
  if(window.MindAlong)window.MindAlong.setState({readouts});
}
function field(name,value) {
  const input=byId(name);
  input.value=value;
  input.dispatchEvent(new Event('input',{bubbles:true}));
}
