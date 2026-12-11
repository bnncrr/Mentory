import {createElement as h} from 'react';
import {DEEP_VIEW_CSS, ViewUi, WidgetCard} from '/vendor/deep-view/react/index.js';
import '/vendor/openmaic/react-dom.js';
import {renderMarkdown} from './markdown.js';

const labels = new Map(Object.entries({
  Cancel:'取消', Confirm:'确认', Submit:'提交', Send:'发送', Selected:'已选择',
  View:'视图', 'View as chart':'以图表查看', 'View as table':'以表格查看', 'Copy data':'复制数据',
  'Download image':'下载图片', 'Chart options':'图表选项', Chart:'图表', 'Chart {n}':'图表 {n}',
  Copied:'已复制', Copy:'复制', Value:'数值', Series:'数列', Sources:'来源', Progress:'进度',
  'Your answer':'你的回答', 'This view tried to open a page and was stopped.':'视图已停止跳转。',
}));
const Markdown = ({text}) => h('div', {className:'message-content', dangerouslySetInnerHTML:{__html:renderMarkdown(String(text??''))}});
const names = {t:(key, args={})=>(labels.get(key)??key).replace(/\{(\w+)\}/g, (token,name)=>args[name]??token), Markdown};
const css = document.createElement('style');
css.textContent = DEEP_VIEW_CSS;
document.head.append(css);

export function mountNativeViews(panel, submit) {
  const roots = new Map();
  return (messages, pending, busy) => {
    const views = new Map();
    const answers = new Map();
    for (const message of messages) {
      for (const view of message.views??[]) views.set(view.id,view);
      if (message.viewAnswer) answers.set(message.viewAnswer.id,message.viewAnswer);
    }
    if (pending) views.set(pending.id,pending);
    for (const [node,root] of roots) {
      if (panel.contains(node)) continue;
      root.unmount();
      roots.delete(node);
    }
    for (const node of panel.querySelectorAll('[data-native-view]')) {
      const card = views.get(node.dataset.nativeView);
      if (!card) continue;
      let root = roots.get(node);
      if (!root) {
        root = globalThis.ReactDOM.createRoot(node);
        roots.set(node,root);
      }
      const awaiting = card.interactive && pending?.id===card.id;
      root.render(h(ViewUi.Provider,{value:names},h(WidgetCard,{
        title:card.title, view:card.view, busy, settled:card.interactive&&!awaiting,
        answer:answers.get(card.id),
        onSubmit:awaiting ? (action,values)=>submit({id:card.id,action,values}) : undefined,
      })));
    }
  };
}
