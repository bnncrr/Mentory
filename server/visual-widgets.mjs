import { parse } from 'mathjs';

const escape = value => String(value).replace(/[<>&"']/g, c => ({'<':'&lt;', '>':'&gt;', '&':'&amp;', '"':'&quot;', "'":'&#39;'})[c]);
const json = value => JSON.stringify(value).replaceAll('<', '\\u003c');
const functions = new Set(['abs','sqrt','cbrt','exp','sin','cos','asin','acos','atan','log','log10']);
const operators = { add: '+', subtract: '-', multiply: '*', divide: '/', pow: '**', unaryMinus: '-', unaryPlus: '+' };

function formulaCode(node) {
  if (node.isParenthesisNode) return formulaCode(node.content);
  if (node.isConstantNode && Number.isFinite(node.value)) return String(node.value);
  if (node.isSymbolNode && ['x','a','pi','e'].includes(node.name)) return ({pi:'Math.PI',e:'Math.E'})[node.name] || node.name;
  if (node.isOperatorNode && Object.hasOwn(operators, node.fn)) {
    const args = node.args.map(formulaCode), op = operators[node.fn];
    return args.length === 1 ? `(${op}(${args[0]}))` : `((${args[0]}) ${op} (${args[1]}))`;
  }
  if (node.isFunctionNode && node.name === 'tan' && node.args.length === 1) return `MentoryVisuals.tangent(${formulaCode(node.args[0])})`;
  if (node.isFunctionNode && ['min','max'].includes(node.name) && node.args.length === 2) return `Math.${node.name}(${node.args.map(formulaCode).join(',')})`;
  if (node.isFunctionNode && functions.has(node.name) && node.args.length === 1) return `Math.${node.name}(${formulaCode(node.args[0])})`;
  throw Error('函数图支持 x、参数 a、pi、e、四则运算、幂和常用单变量函数，例如 a*sqrt(x)。');
}

const styles = `
*{box-sizing:border-box}body{padding:18px;margin:0;font:18px/1.55 system-ui,sans-serif;color:var(--mindalong-ink,#242b3b);background:var(--mindalong-paper,#fffefc)}
figure{margin:0}figcaption{font-size:19px;margin-bottom:8px}svg{display:block;width:100%;height:auto;max-height:340px;overflow:visible;background:#f5f7fc;border-radius:6px}
input,select,button{font:inherit;accent-color:var(--mindalong-accent,#3648a3)}input[type=range]{width:100%}button,select{border:1px solid #c9d2e2;border-radius:6px;background:#fff;padding:5px 9px;color:inherit}
button{cursor:pointer}button:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid #8291d6;outline-offset:2px}label{font-size:15px}.controls{display:flex;gap:20px;flex-wrap:wrap;margin-top:10px}.controls label{min-width:100px;flex:1}output{font-variant-numeric:tabular-nums}.readout{font-size:15px;color:#45536d;margin-top:6px}
select{max-width:100%;margin-left:8px}.focus{margin:14px 0;padding:13px 16px;border-left:4px solid var(--mindalong-accent,#3648a3);background:#eef1fa}.focus h3,.focus p{margin:0}.focus h3{font-size:20px}.focus p{font-size:16px;white-space:pre-wrap}.relations{display:grid;gap:7px}.relations button{display:flex;align-items:center;gap:10px;text-align:left;font-size:16px}.relations button span{color:#536383;font-size:14px}.relations button b{font-weight:600}
`;
function documentHtml(body, script) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${styles}</style></head><body>${body}<script src="/vendor/mentory/teaching-visuals.js"></script><script>${script}</script></body></html>`;
}
function bounds(value, fallback) {
  const interval = value === undefined ? fallback : value;
  if (!Array.isArray(interval) || interval.length !== 2 || !interval.every(n => Number.isFinite(n) && Math.abs(n) <= 1e9) || interval[0] >= interval[1]) throw Error('作图区间应填写两个从小到大的有限数值（绝对值不超过十亿）。');
  return interval;
}
export function functionPlot(args) {
  if (!args.expression?.trim()) throw Error('请输入函数，例如 a*x^2。');
  const node = parse(args.expression), code = formulaCode(node);
  const [xmin,xmax] = bounds(args.xRange, [-5,5]), [ymin,ymax] = bounds(args.yRange, [-5,5]);
  const hasA = node.filter(n => n.isSymbolNode && n.name === 'a').length > 0;
  const [amin,amax] = bounds(args.aRange, [-3,3]);
  const a = args.aValue ?? Math.min(amax,Math.max(amin,1));
  if (!Number.isFinite(a) || a < amin || a > amax) throw Error('参数初值须落在 aRange 范围内。');
  const body = `<figure><figcaption>\\(y=${escape(node.toTex())}\\)</figcaption><svg id="graph" viewBox="0 0 640 270" role="img" aria-label="函数图像及当前取样点"><defs><clipPath id="plot-area"><rect x="62" y="10" width="556" height="226"/></clipPath></defs><g id="grid"></g><g clip-path="url(#plot-area)"><path id="curve" fill="none" stroke="var(--mindalong-accent,#3648a3)" stroke-width="3"/><circle id="point" r="5" fill="#b65f48" stroke="white" stroke-width="1.5"/></g></svg></figure>
    <div class="controls">${hasA ? `<label>参数 a <output id="a-read"></output><input aria-label="参数 a" id="a" type="range" min="${amin}" max="${amax}" step="any" value="${a}"></label>` : ''}<label>取样位置 x <output id="x-read"></output><input id="x" aria-label="取样位置 x" type="range" min="${xmin}" max="${xmax}" step="any" value="${(xmin+xmax)/2}"></label></div><div id="result" class="readout" aria-live="polite"></div>`;
  return documentHtml(body, `MentoryVisuals.plot((x,a)=>${code},${json({xmin,xmax,ymin,ymax})});`);
}
export function relationMap({ nodes, links }) {
  if (!Array.isArray(nodes) || nodes.length < 2 || nodes.some(n => typeof n?.label !== 'string' || !n.label.trim() || n.detail != null && typeof n.detail !== 'string') || new Set(nodes.map(n=>n.label)).size !== nodes.length) throw Error('关系图需要 至少两个名称清楚且互不重复的概念。');
  const names = new Set(nodes.map(n => n.label));
  if (!Array.isArray(links) || !links.length || links.some(l => !names.has(l?.from) || !names.has(l.to) || typeof l.label !== 'string' || !l.label.trim())) throw Error('关系线需要已有概念的 from、to 名称，以及关系 label。');
  const body = `<label>查看概念<select id="concept" aria-label="查看概念">${nodes.map(n => `<option>${escape(n.label)}</option>`).join('')}</select></label><article class="focus"><h3></h3><p></p></article><div class="relations" aria-label="与当前概念相连的关系"></div>`;
  return documentHtml(body, `MentoryVisuals.relations(${json(nodes.map(({label,detail})=>({label,detail})))},${json(links.map(({from,to,label})=>({from,to,label})))});`);
}
