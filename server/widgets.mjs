import { graphDocument } from './graph-widget.mjs';
import { functionPlot, relationMap } from './visual-widgets.mjs';
import { postProcessInteractiveHtml } from '@openmaic/generation';

export function processWidget(html) {
  if (typeof html !== 'string' || !html.trim() || html.length > 180000) throw new Error('教具 HTML 不能为空或超过180KB。');
  return postProcessInteractiveHtml(html);
}
function stepsWidget(steps) {
  if(!Array.isArray(steps) || !steps.length)throw Error('请提供这张教具要展示的步骤。');
  return {kind:'steps',state:{step:0},steps};
}

export function teachingWidget(args) {
  switch (args.kind) {
    case 'steps': return stepsWidget(args.steps);
    case 'jsxgraph': return {kind:'jsxgraph',html:processWidget(graphDocument(args)),state:{}};
    case 'plot': return { kind: 'plot', html: processWidget(functionPlot(args)), state: {} };
    case 'relations': return { kind: 'relations', html: processWidget(relationMap(args)), state: {} };
    case 'html': return { kind: 'html', html: processWidget(args.html), state: {} };
    default: throw Error('未知教具类型。');
  }
}
