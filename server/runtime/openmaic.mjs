import {boardWidgetTargetParameters} from '../teaching-tools.mjs';

const entry = new URL('../../.runtime/openmaic/lib/index.js', import.meta.url);
export const openMaicBoardTools = Object.freeze(['openmaic_widget', 'openmaic_render', 'openmaic_slide']);
const openMaicTools = new Set([...openMaicBoardTools, 'openmaic_generate']);

function slideDocument(metadata) {
  const json = JSON.stringify(metadata).replaceAll('<','\\u003c');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<style>body{margin:0;font:15px/1.5 system-ui,sans-serif;color:var(--mindalong-ink);background:var(--mindalong-paper)}</style></head>
<body><div id="openmaic-slide"></div><script type="application/json" id="openmaic-slide-data">${json}</script>
<script src="/vendor/openmaic/react.js"></script><script src="/vendor/openmaic/react-dom.js"></script>
<script src="/vendor/openmaic-slide.js"></script><script src="/vendor/openmaic/client.js"></script></body></html>`;
}

export function openMaicRuntimeRow(config) {
  return {
    id: 'dsh-openmaic',
    name: entry.href,
    ...(config.openMaic ? {config: config.openMaic} : {}),
  };
}

// Keep the upstream definition, validator, and presentation metadata. The
// existing board tool remains the single writer for all forms of HTML cards.
export function mountOpenMaicBoard(ctx, agent, writeWidget, observe) {
  return openMaicBoardTools.map(name => {
    const native = ctx.tools.get(name);
    if (!native) throw new Error(`课堂运行缺少 OpenMAIC 工具 ${name}。`);
    return agent.ctx.tools.register({
      ...native,
      description: `${native.description} 内容会保存到本间课堂的常驻黑板。修订可以沿用 pageId 和 blockId。${name==='openmaic_widget'?'使用有标签的控件、稳定的 id 和可见 output，用 for 声明读数所依赖的控件。固定读数标记 data-fixed-readout。':''}学生操作后的读数以本次提交的 board_read 为准。`,
      parameters: {
        ...native.parameters,
        properties: {
          ...native.parameters.properties,
          pageId:boardWidgetTargetParameters.pageId,
          blockId:boardWidgetTargetParameters.blockId,
        },
      },
      isConcurrencySafe: () => false,
      output: {
        schema: {
          ...native.output.schema,
          required: [...(native.output.schema.required ?? []), 'board'],
          properties: {
            ...native.output.schema.properties,
            board: {type:'object', additionalProperties:true},
          },
        },
        render: (_args, value) => [{type:'text', text:JSON.stringify(value.board)}],
        presentationMeta: (args, value) => ({...native.output.presentationMeta(args, value), board: value.board}),
      },
      async execute(args, execution) {
        execution.signal.throwIfAborted();
        const {pageId,blockId,...content}=args;
        const value = await native.execute(content, execution);
        const html = value.slide ? slideDocument(native.output.presentationMeta(content,value)) : value.html ?? value.fragment;
        const widget = {kind:'html',title:value.title,html,
          ...(pageId===undefined?{}:{pageId}),...(blockId===undefined?{}:{blockId})};
        const board = await writeWidget(widget, execution);
        observe?.(widget, board);
        return {...value, board};
      },
    });
  });
}

export function openMaicToolAvailable(name, {board, remote}) {
  if (!openMaicTools.has(name)) return true;
  if (name === 'openmaic_generate') return remote;
  return board && openMaicBoardTools.includes(name);
}

export function filterOpenMaicPrompts(sections, permissions) {
  const bySection = {
    'tool:dsh-openmaic': 'openmaic_generate',
    'tool:dsh-openmaic-render': 'openmaic_render',
    'tool:dsh-openmaic-widget': 'openmaic_widget',
    'tool:dsh-openmaic-slide': 'openmaic_slide',
  };
  return sections.filter(section => !Object.hasOwn(bySection,section.name) ||
    openMaicToolAvailable(bySection[section.name],permissions));
}

export function filterOpenMaicSkillCatalog(message,{board}) {
  if(board || message.source?.kind!=='skill-catalog')return message;
  const authoring=new Set(['openmaic-widget','openmaic-render','openmaic-slide']);
  const entries=message.source.entries.filter(entry=>!authoring.has(entry.name));
  if(entries.length===message.source.entries.length)return message;
  const content=message.content.map(block=>block.type==='text' ? {...block,text:block.text.split('\n')
    .filter(line=>!/^\s*- `openmaic-(?:widget|render|slide)`:/u.test(line)).join('\n')} : block);
  return {...message,source:{...message.source,entries},content};
}
