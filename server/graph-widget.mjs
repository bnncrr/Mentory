import { Script } from 'node:vm';

const escape = text => text.replace(/[<>&"']/g,c=>({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&#39;'})[c]);
export function graphDocument({scene, instruction='', boundingBox=[-5,5,5,-5], axes=true, equalUnits=true, xLabel='', yLabel='', formula=''}) {
  if(typeof scene!=='string' || !scene.trim())throw Error('请输入本题的 JSXGraph 构图代码。');
  if(typeof instruction!=='string')throw Error('操作说明需要使用文字。');
  if(!Array.isArray(boundingBox)||boundingBox.length!==4||!boundingBox.every(x=>Number.isFinite(x)&&Math.abs(x)<=1e9)||boundingBox[0]>=boundingBox[2]||boundingBox[1]<=boundingBox[3])throw Error('boundingBox 为四个有限数值 [左, 上, 右, 下]，宽和高必须为正。');
  if(![xLabel,yLabel].every(label=>typeof label==='string'))throw Error('坐标轴标签需要使用文字。');
  if(typeof formula!=='string')throw Error('图下的模型公式需要使用文字。');
  const setup='function(context){\n"use strict";\nconst {board,JXG,remember,readout,parameter,curve}=context;\n'+scene+'\n}';
  // Compile for syntax only. All teacher-authored code executes in the opaque browser frame.
  try { new Script('('+setup+')',{filename:'graph-scene.js'}); }
  catch(error){throw Error('JSXGraph 构图语法有误：'+error.message);}
  const opts=JSON.stringify({boundingBox,axes:!!axes,equalUnits:!!equalUnits});
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<link rel="stylesheet" href="/vendor/jsxgraph/jsxgraph.css">
<link rel="stylesheet" href="/vendor/mentory/graph-widget.css">
<script src="/vendor/jsxgraph/jsxgraphcore.js"></script></head><body>
${instruction?'<p class="graph-instruction">'+escape(instruction)+'</p>':''}
<div class="plot-header"><span class="axis-label">${escape(yLabel)}</span><div id="graph-legend" aria-label="曲线图例"></div></div>
<div id="graph" class="jxgbox" role="group" aria-label="互动绘图"></div>
${xLabel?'<p class="axis-label horizontal-axis">'+escape(xLabel)+'</p>':''}
<dl id="readouts" aria-label="观测值"></dl><div id="graph-parameters" aria-label="调整参数"></div>
<div class="graph-foot">${formula?'<p class="graph-formula"><span>模型</span> \\('+escape(formula)+'\\)</p>':''}<footer><button id="graph-reset" type="button" hidden>恢复初始位置</button></footer></div><p id="graph-error" role="status"></p>
<script src="/vendor/mentory/graph-widget.js"></script><script>MentoryGraph.mount(${opts},${setup.replace(/<\/script/gi,'<\\/script')});</script></body></html>`;
}

const graphExample = {
  kind:'jsxgraph',blockId:'measurement',title:'两点间的距离',instruction:'拖动 B，观察两点之间的距离。',
  boundingBox:[-1,6,8,-1],axes:true,
  scene:`const A=board.create('point',[0,0],{name:'A',fixed:true});
const B=remember('B',board.create('point',[3,4],{name:'B'}));
board.create('segment',[A,B],{strokeWidth:3});
readout('距离',()=>A.Dist(B).toFixed(2));`
};
const capabilities = {
  plot:{use:'一条函数曲线，移动取样位置或改变参数 a',example:{kind:'plot',blockId:'curve',expression:'a*sqrt(x)',xRange:[0,9],yRange:[0,9],aRange:[0,3],aValue:1}},
  jsxgraph:{use:'拖动对象或滑块，探查相互约束的量。可自定义几何、函数、向量、数据图或其他坐标模型。',
    library:'本地 JSXGraph 1.14.3，使用标准 board.create(type, parents, attributes)。',
    contract:['scene 是同步 JavaScript 函数体。宿主提供 board、JXG、remember、readout、parameter、curve；已创建 SVG 画板，无需 initBoard 或 import。',
      "为自由点或 JSXGraph 滑块调用 remember('稳定键', element)，恢复拖动结果；约束点、辅助线和文本通过标准 JSXGraph 依赖随之更新。",
      '题设中的点必须沿轨迹移动时，将它建为该轨迹的 glider；只给自由点一个满足关系的初值，拖动后会脱离。图上连线和公式读数从同一组受约束坐标计算。',
      "readout('量名', ()=>数值或带单位的字符串) 同步更新图下方的观测值。当前点、滑块和读数也写入板书状态。",
      "用 parameter('k', '曲率', …) 创建带稳定 id graph-param-k 的表单滑块。画在 SVG 坐标区里的 JSXGraph 滑块由学生直接拖动，不是表单控件。",
      'boundingBox 顺序是 [左, 上, 右, 下]。几何图形默认两轴等比例；两轴单位不同的费用、时间或数据图可设 equalUnits=false。重编同一教具沿用 blockId 和仍然适用的稳定键；学生明确要求复位时可用 resetState=true。',
      '可用原生 JavaScript 数学计算。使用本地已给的库，避免网络、时钟、随机数据和无限循环。预览会报告实际动作和可见读数。'],
    examples:[{id:'measurement',use:'自由点、固定点与距离读数的最小语法示例。'}],
    patterns:{
      linkedCurves:"const k=parameter('k','曲率',{min:0.1,max:1,value:0.3,step:0.1}); const f=x=>k()*x*x; curve('曲线 A',f,[0,5]); curve('曲线 B',x=>f(x)+2,[0,5]); readout('A 在 x=2 的值',()=>f(2),{series:'曲线 A'});",
      functiongraph:"const f=x=>2*x+1; board.create('functiongraph',[f,0,10]);",
      pointOnCurve:"const f=x=>2*x+1; const graph=curve('轨迹',f,[0,5]); const P=remember('sample',board.create('glider',[1,f(1),graph],{name:'P'})); readout('点的纵坐标',()=>P.Y());",
      slider:"const t=remember('t',board.create('slider',[[0,4],[4,4],[0,2,6]],{name:'t',snapWidth:0.1})); readout('t',()=>t.Value());",
      slice:"const t=parameter('section','取样位置',{min:0,max:4,value:1,step:0.1}); board.create('segment',[[()=>t(),0],[()=>t(),()=>f(t())]],{fixed:true}); readout('截线长度',()=>Math.abs(f(t())).toFixed(2));",
      dependentPoint:"board.create('point',[()=>t.Value(),()=>f(t.Value())],{name:'观察点',fixed:true});",
    }},
  relations:{use:'沿带方向和条件的关系探索多个概念、角色或过程',example:{kind:'relations',nodes:[{label:'观察',detail:'记录可复查的事实'},{label:'解释',detail:'提出可检验的原因'}],links:[{from:'观察',to:'解释',label:'为推断提供依据'}]}},
  steps:{use:'逐步展示推导、论证或文本解析',example:{kind:'steps',steps:['写出假设','用证据检验假设','解释结论的适用条件']}},
  html:{use:'需要自订界面、实验流程、选择题或交互叙事时，给出自包含 HTML、CSS、JavaScript。',contract:['在 OpenMAIC 沙箱内使用本地 KaTeX、原生 SVG、Canvas 和表单。也可用 /vendor/jsxgraph/jsxgraphcore.js 与 /vendor/jsxgraph/jsxgraph.css。','交互元素用稳定 id，表单自动保存。其他状态读 Mentory.getState()，改动后调用 Mentory.setState(普通 JSON 对象)。用一个更新函数完成初次绘制和输入后的重算。给动态结果用带 id 的可见 output，并用 for 指向驱动它的表单控件 id。固定量用普通文本或在 output 上加 data-fixed-readout；其他需要回读的文本可设 data-readout。','同一 blockId 可迭代。发布预览在独立副本试调控件，检查中间取值和边界的实际读数。回执记录实际执行的输入与点击，以及当时的显示结果。保留在界面上显示的精度。'],example:{kind:'html',title:'分类练习',html:'<label>证据类别<select id="choice"><option>请选择</option><option>观察记录</option><option>解释假设</option></select></label>'}},
};
export function widgetCapabilities(kind,example) {
  if(example){
    if(kind==='jsxgraph' && example==='measurement')return {kind,example:graphExample};
    throw Error('请选择该类教具已列出的示例。');
  }
  if(!kind)return {available:Object.entries(capabilities).map(([kind,entry])=>({kind,use:entry.use})),next:'指定 kind 可读取对应参数示例。选择有助于回答当前问题的能力，再调用 board_widget；已有教具及学生状态可用 board_read 查看。'};
  if(!Object.hasOwn(capabilities,kind))throw Error('未找到这种教具能力，请先列出可用种类。');
  return {kind,...capabilities[kind]};
}
